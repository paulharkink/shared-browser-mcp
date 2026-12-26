# Shared Browser MCP

Give MCP agents access to tabs that a person explicitly lends through the [OpenCode Browse extension](https://opencode.ai/product/browse). This project runs the Browse relay and MCP server behind a TLS gateway. Each configured agent has its own bearer credential, which can be revoked independently.

This is an independent integration built on `@opencode/browse` and Supergateway. It is not affiliated with OpenCode or Supergateway. The versions are pinned in `package-lock.json`; upgrading Browse requires checking that its lent-tab behavior and tool schemas remain compatible.

## What the gateway allows

- Agents can list and interact with **explicitly lent** tabs. A tab ID is required for browser operations.
- Agents cannot use the exposed tools to create or close tabs, execute arbitrary scripts, or inspect unshared tabs. Popups that a website opens are not accessible unless explicitly lent.
- Taking a tab back prevents later operations. The gateway also checks for revocation while a response is in progress, approximately once per second; this is best effort, not instantaneous undo of a browser action already performed.
- All authenticated agents share access to the tabs that are lent. Credentials distinguish agents and can be individually disabled; they do not bind access to a conversation or site.

This is a **practical guardrail**, not a sandbox or a defense against an agent that can change the gateway, credentials, deployment, or browser extension. An allowed page can itself navigate, make network requests, or open a popup. Do not lend sensitive pages to agents you do not trust.

The Browse relay's extension connection uses unencrypted WebSocket traffic. Keep it on the local machine or restrict its port to a trusted private network; do not expose it directly to the internet. Tailscale is one optional way to provide a private network, not a dependency of this project. The MCP endpoint uses TLS and bearer tokens. Keep tokens secret and make clients verify the certificate and hostname. The `/healthz` endpoint is unauthenticated and should be network-restricted too.

## Run with Docker

This example binds the MCP gateway and Browse relay to localhost. It requires Docker and a browser running on the same host; no VPN or Tailscale installation is required. For a browser on another machine, see the remote connection note below.

1. Build the image and prepare local directories:

   ```sh
   docker build -t shared-browser-mcp:local .
   mkdir -p config/tls config/credentials/agent-a config/credentials/agent-b config/enabled state
   chmod 700 config config/tls config/credentials config/credentials/agent-a config/credentials/agent-b state
   ```

2. Create a local certificate and independent random credentials. The example certificate is for `localhost` only; distribute its public certificate as a trust anchor to MCP clients, and keep the private key and tokens private.

   ```sh
   umask 077
   openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
     -keyout config/tls/tls.key -out config/tls/tls.crt \
     -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost'
   openssl rand -hex 32 > config/credentials/agent-a/token
   openssl rand -hex 32 > config/credentials/agent-b/token
   printf 'true\n' > config/enabled/agent-a
   printf 'true\n' > config/enabled/agent-b
   ```

3. Run the service. State must persist across restarts to retain the Browse pairing. Running with your local UID lets the container read the private bind-mounted files without making them world-readable.

   ```sh
   docker run -d --name shared-browser-mcp \
     --user "$(id -u):$(id -g)" \
     -p 127.0.0.1:8443:8443 -p 127.0.0.1:19988:19988 \
     -e SHARED_BROWSER_AGENTS=agent-a,agent-b \
     --mount "type=bind,src=$PWD/config/tls,dst=/run/shared-browser/tls,readonly" \
     --mount "type=bind,src=$PWD/config/credentials,dst=/run/shared-browser/credentials,readonly" \
     --mount "type=bind,src=$PWD/config/enabled,dst=/run/shared-browser/enabled,readonly" \
     --mount "type=bind,src=$PWD/state,dst=/var/lib/shared-browser" \
     shared-browser-mcp:local
   ```

4. Generate a pairing code:

   ```sh
   docker exec shared-browser-mcp /opt/shared-browser/node_modules/.bin/browse pair --wait-seconds 120
   ```

   In the Browse extension, connect to `127.0.0.1:19988` with the displayed one-time code. Explicitly lend the tabs you want agents to use. Pairing codes are sensitive; do not publish them.

   For a browser on a different machine, bind port `19988` to an address on a trusted private network that the browser can reach, and enter that address in the extension. A VPN, a private LAN with appropriate controls, or a separately managed Tailscale service are possible deployment choices; the relay itself is unencrypted.

5. Configure each MCP client for Streamable HTTP at `https://localhost:8443/mcp`. Set its `Authorization` header to `Bearer ` followed by that agent's token, and configure it to trust `config/tls/tls.crt` while verifying `localhost`. Client configuration differs by application. Treat any configuration containing the token as a secret.

   To connect a client from another machine, explicitly restrict the MCP port to a trusted interface, use a certificate whose subject alternative name matches the address the client uses, and configure the client to trust its issuing CA. Do not disable certificate verification.

## Credentials and configuration

`SHARED_BROWSER_AGENTS` is required: a comma-separated list of 1–100 unique names containing lowercase ASCII letters, numbers, `_` or `-`, beginning with a letter or number. Only named agents with both an enabled file containing `true` and a nonempty token file can authenticate. For a name `agent-a`, the default files are:

```text
/run/shared-browser/enabled/agent-a
/run/shared-browser/credentials/agent-a/token
```

Disable an agent by changing its enabled file to `false` or removing its token file. Rotate it by replacing its token file; the gateway reads credentials on each request. Duplicate token values fail closed for the affected identities. If rotating mounted files, ensure the mount mechanism makes updates visible inside the container.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SHARED_BROWSER_AGENTS` | required | Allowed agent names |
| `SHARED_BROWSER_CREDENTIAL_DIR` | `/run/shared-browser/credentials` | Directory containing `<agent>/token` files |
| `SHARED_BROWSER_ENABLED_DIR` | `/run/shared-browser/enabled` | Directory containing per-agent enabled files |
| `SHARED_BROWSER_TLS_CERT` | `/run/shared-browser/tls/tls.crt` | PEM certificate chain |
| `SHARED_BROWSER_TLS_KEY` | `/run/shared-browser/tls/tls.key` | PEM private key |
| `SHARED_BROWSER_TLS_PORT` | `8443` | Gateway TLS port |
| `SHARED_BROWSER_GATEWAY_PORT` | `8000` | Internal loopback-only MCP bridge port |

The gateway reloads a changed certificate and key periodically. The relay uses persistent state under `$HOME`, `/var/lib/shared-browser` in the image. Back up or preserve that directory if the pairing should survive replacement. Never commit or publish state, credentials, private keys or pairing codes.

## Development and verification

Requires Node.js, npm, Python 3 and OpenSSL. Run from the project directory:

```sh
npm ci --ignore-scripts
npm test
```

The tests exercise the TLS proxy with a simulated upstream and run a smoke test with the actual Browse relay and MCP bridge. They check authentication, certificate verification, tab filtering and revocation without controlling a real browser. A real extension pairing and live browser operation are separate manual integration checks.

## CI and releases

GitHub Actions runs the unit and integration smoke tests, builds the container, and smoke-tests the built image. For pull requests from this repository it also publishes the independently smoke-tested image to GHCR as `candidate-pr-<number>-<head-sha>`; forked and Dependabot pull requests do not publish candidates or need package-write access. Candidate tags are for testing and must not be treated as releases.

A push of a `vMAJOR.MINOR.PATCH` tag triggers a fresh build and smoke test, publishes `ghcr.io/paulharkink/shared-browser-mcp:<tag>`, and creates a GitHub Release containing its immutable image digest. Pin deployments by that digest. The GitHub Actions token provides package-write and release permissions only to the publishing jobs.

GitHub makes a newly created container package **private by default**, even for a public repository. A package administrator must change its visibility to public before unauthenticated users or clusters can pull it. Publishing a tag does not automatically make the package public. See [GitHub's package visibility documentation](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).

## Dependency updates

GitHub Dependabot checks npm dependencies, the Docker base image and GitHub Actions weekly and opens separate pull requests for updates. Pull requests run the normal tests and container smoke test; they are not merged or released automatically. In particular, review Browse upgrades and verify the extension and lent-tab behavior against a real browser before releasing them.

## License

MIT; see [LICENSE](LICENSE). Browse and Supergateway are separate dependencies with their own licenses; see their package metadata and distribution files.
