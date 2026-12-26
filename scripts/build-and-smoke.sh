#!/bin/sh
set -eu
: "${1:?Pass an image tag}"
docker build --label "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY:-paulharkink/shared-browser-mcp}" -t "$1" .
docker run --rm -i --entrypoint /bin/sh "$1" < scripts/container-smoke.sh
