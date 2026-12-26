FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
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
