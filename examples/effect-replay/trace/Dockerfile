# syntax=docker/dockerfile:1
# The replay's toolchain (.cloudflare/ci/Dockerfile), for linux/arm64 on a Mac, to trace each
# job's reads locally with effect-ci-trace. Same versions; arm64 downloads. No baked pnpm store
# or test-image archives: a volume holds the store, and the Container's own dockerd pulls the
# test images once into another volume.
FROM debian:trixie-slim

ARG NODE_VERSION=26.12.1
ARG NODE_MINIMUM=22.19.0
ARG NODE_24=24
ARG PNPM_VERSION=11.20.0
ARG DENO_VERSION=v2.9.6
ARG BUN_VERSION=1.4.5
ARG RUST_VERSION=1.99.0
ARG PLAYWRIGHT_VERSION=1.65.1

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install --yes --no-install-recommends bash build-essential ca-certificates curl git iptables jq \
    procps python3 sudo tini unzip xz-utils docker.io docker-cli \
  && rm -rf /var/lib/apt/lists/*

RUN set -eux; \
  v24="$(curl --retry 5 --retry-all-errors -fsSL https://nodejs.org/dist/latest-v${NODE_24}.x/SHASUMS256.txt | grep -o 'node-v[0-9.]*-linux-arm64.tar.xz' | head -1 | sed 's/node-v\(.*\)-linux-arm64.tar.xz/\1/')"; \
  for v in "$NODE_VERSION" "$NODE_MINIMUM" "$v24"; do \
    curl --retry 5 --retry-all-errors -fsSL "https://nodejs.org/dist/v$v/node-v$v-linux-arm64.tar.xz" | tar -xJ -C /opt; \
    mv "/opt/node-v$v-linux-arm64" "/opt/node-$v"; \
  done; \
  ln -s "/opt/node-$v24" /opt/node-24; \
  ln -s "/opt/node-$NODE_MINIMUM" /opt/node-minimum; \
  ln -s "/opt/node-$NODE_VERSION" /opt/node-default
ENV PATH=/opt/node-default/bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN set -eux; \
  npm install --global --no-fund --no-audit --loglevel=error "pnpm@$PNPM_VERSION"; \
  ln -s /opt/node-default/bin/pnpm /usr/local/bin/pnpm; ln -s /opt/node-default/bin/pnpx /usr/local/bin/pnpx; \
  curl --retry 5 --retry-all-errors -fsSL -o /tmp/deno.zip "https://github.com/denoland/deno/releases/download/$DENO_VERSION/deno-aarch64-unknown-linux-gnu.zip"; \
  unzip -q /tmp/deno.zip -d /usr/local/bin; \
  curl --retry 5 --retry-all-errors -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-aarch64.zip"; \
  unzip -q /tmp/bun.zip -d /tmp; mv /tmp/bun-linux-aarch64/bun /usr/local/bin/bun; ln -s bun /usr/local/bin/bunx; \
  rm -rf /tmp/*.zip /tmp/bun-linux-aarch64; deno --version; bun --version; pnpm --version

RUN useradd --create-home --uid 1001 --shell /bin/bash --groups docker,sudo runner \
  && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner \
  && mkdir -p /workspace /ms-playwright /opt/pnpm-store && chown runner:runner /workspace /ms-playwright /opt/pnpm-store

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx --yes "playwright@$PLAYWRIGHT_VERSION" install --with-deps chromium \
  && chown -R runner:runner /ms-playwright && rm -rf /var/lib/apt/lists/* /root/.npm

USER runner
RUN set -eu; \
  installer="$(mktemp -d)/rustup-init"; \
  curl --proto '=https' --tlsv1.2 -fsS -o "$installer" \
    https://static.rust-lang.org/rustup/archive/1.29.0/aarch64-unknown-linux-gnu/rustup-init; \
  printf '%s  %s\n' '9732d6c5e2a098d3521fca8145d826ae0aaa067ef2385ead08e6feac88fa5792' "$installer" | sha256sum --check --strict; \
  chmod +x "$installer"; \
  "$installer" -y --no-modify-path --default-toolchain none; \
  rm "$installer"; rmdir "${installer%/*}"; \
  /home/runner/.cargo/bin/rustup toolchain install "$RUST_VERSION" --profile minimal --component rustfmt --target wasm32-unknown-unknown \
  && /home/runner/.cargo/bin/rustup default "$RUST_VERSION"
USER root

COPY effect-ci-trace /usr/local/bin/effect-ci-trace
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["sleep", "infinity"]
