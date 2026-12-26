#!/usr/bin/env python3
"""Run the actual relay, MCP bridge and TLS proxy without a real browser."""
import os
import signal
import socket
import subprocess
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]

def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return str(sock.getsockname()[1])

with tempfile.TemporaryDirectory() as home:
    path = Path(home)
    cert, key = path / 'tls.crt', path / 'tls.key'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', str(key), '-out', str(cert), '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=DNS:localhost'], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    credentials, enabled = path / 'credentials', path / 'enabled'
    enabled.mkdir()
    for name in ('alpha', 'beta', 'gamma', 'delta', 'epsilon'):
        (credentials / name).mkdir(parents=True)
        (credentials / name / 'token').write_text('fixture-' + name)
        (enabled / name).write_text('true')
    env = dict(os.environ, SHARED_BROWSER_AGENTS='alpha,beta,gamma,delta,epsilon', HOME=home, OPENCODE_BROWSER_PORT=port(), OPENCODE_BROWSER_AUTO_UPDATE='off',
               SHARED_BROWSER_GATEWAY_PORT=port(), SHARED_BROWSER_TLS_PORT=port(),
               SHARED_BROWSER_TLS_CERT=str(cert), SHARED_BROWSER_TLS_KEY=str(key),
               SHARED_BROWSER_CREDENTIAL_DIR=str(credentials), SHARED_BROWSER_ENABLED_DIR=str(enabled),
               SHARED_BROWSER_PROXY_SCRIPT=str(root / 'tls-proxy.js'), NODE_OPTIONS='--dns-result-order=ipv4first',
               PATH=str(root / 'node_modules/.bin') + os.pathsep + os.environ['PATH'])
    with tempfile.TemporaryFile(mode='w+') as log:
        subprocess.run(['node', str(root / 'test/lent-smoke.js')], env=env, check=True, timeout=30)
        process = subprocess.Popen([str(root / 'entrypoint.sh')], env=env, start_new_session=True,
                                   stdout=log, stderr=log)
        try:
            subprocess.run(['node', str(root / 'test/ci-smoke.js')], env=env, check=True, timeout=100)
        finally:
            os.killpg(process.pid, signal.SIGTERM); process.wait(timeout=10)
            log.seek(0)
            assert 'fixture-' not in log.read(), 'credential leaked to service logs'
