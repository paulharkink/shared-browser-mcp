#!/bin/sh
# Run inside the built image. The test data and keys exist only in the container.
set -eu
export HOME=/tmp/shared-browser-smoke
export SHARED_BROWSER_TLS_CERT="$HOME/tls.crt" SHARED_BROWSER_TLS_KEY="$HOME/tls.key"
export SHARED_BROWSER_CREDENTIAL_DIR="$HOME/credentials" SHARED_BROWSER_ENABLED_DIR="$HOME/enabled"
export SHARED_BROWSER_AGENTS=alpha,beta,gamma,delta,epsilon
export NODE_OPTIONS=--dns-result-order=ipv4first
mkdir -p "$HOME" "$SHARED_BROWSER_CREDENTIAL_DIR" "$SHARED_BROWSER_ENABLED_DIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -keyout "$SHARED_BROWSER_TLS_KEY" -out "$SHARED_BROWSER_TLS_CERT" \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost >/dev/null 2>&1
for name in alpha beta gamma delta epsilon; do
  mkdir -p "$SHARED_BROWSER_CREDENTIAL_DIR/$name"
  printf 'fixture-%s' "$name" > "$SHARED_BROWSER_CREDENTIAL_DIR/$name/token"
  printf true > "$SHARED_BROWSER_ENABLED_DIR/$name"
done
node /opt/shared-browser/lent-smoke.js
/usr/local/bin/shared-browser &
service=$!
trap 'kill "$service" 2>/dev/null || true' EXIT TERM INT
node /opt/shared-browser/ci-smoke.js
