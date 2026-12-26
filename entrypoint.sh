#!/bin/sh
set -eu
umask 077
mkdir -p "$HOME/.config/browse" "$HOME/.local/share/browse"
printf '{"hostname":"0.0.0.0"}\n' > "$HOME/.config/browse/config.json"
export PATH="/opt/shared-browser/node_modules/.bin:$PATH"
export OPENCODE_BROWSER_MANAGED_RELAY=1
# The only externally accessible gateway is the authenticated TLS proxy.
unset SUPERGATEWAY_API_KEY SUPERGATEWAY_API_KEY_FILE
browse serve &
relay_pid=$!
trap 'kill "$relay_pid" "${gateway_pid:-}" "${proxy_pid:-}" 2>/dev/null || true' EXIT TERM INT
supergateway --stdio 'browse mcp --tools plain' --outputTransport streamableHttp --logLevel none --host 127.0.0.1 --port "${SHARED_BROWSER_GATEWAY_PORT:-8000}" --healthEndpoint /healthz &
gateway_pid=$!
node "${SHARED_BROWSER_PROXY_SCRIPT:-/opt/shared-browser/tls-proxy.js}" &
proxy_pid=$!
while kill -0 "$relay_pid" 2>/dev/null && kill -0 "$gateway_pid" 2>/dev/null && kill -0 "$proxy_pid" 2>/dev/null; do sleep 2; done
exit 1
