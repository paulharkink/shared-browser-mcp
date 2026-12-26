FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/shared-browser
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY tls-proxy.js /opt/shared-browser/
COPY test/ci-smoke.js test/lent-smoke.js /opt/shared-browser/
COPY entrypoint.sh /usr/local/bin/shared-browser
USER 10001:10001
ENV HOME=/var/lib/shared-browser OPENCODE_BROWSER_AUTO_UPDATE=off
ENTRYPOINT ["/usr/local/bin/shared-browser"]
