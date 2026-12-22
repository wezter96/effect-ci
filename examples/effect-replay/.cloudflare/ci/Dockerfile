# syntax=docker/dockerfile:1
# Effect's CI toolchain, for replaying Effect-TS/effect's check.yml on effect-ci.
# Versions are what .github/actions/setup and check.yml install; the replay's
# jobs run as `runner` (passwordless sudo, docker group), like GitHub's runner user.
#
# The build context is the repository root. The image name hashes this file and every
# file it COPYs from the context (scripts/replay.ts), so a new lockfile is a new image:
# its pnpm store is prebaked, and each job's `pnpm install --offline` only links.

# The test images check.yml's pre-pull step pulls, as `docker load` archives: a job
# loads them from disk at Container start instead of pulling. (A prebaked
# /var/lib/docker can't survive image layering: overlay2 whiteouts become layer whiteouts.)
FROM debian:trixie-slim AS test-images
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates skopeo && rm -rf /var/lib/apt/lists/*
RUN set -eux; mkdir /images; n=0; \
  for ref in ghcr.io/tursodatabase/libsql-server:main postgres:14-alpine mysql:lts vitess/vttestserver:mysql80 redis:alpine coredns/coredns:1.14.7; do \
    n=$((n + 1)); \
    case "$ref" in ghcr.io/*) src="$ref";; */*) src="docker.io/$ref";; *) src="docker.io/library/$ref";; esac; \
    skopeo --override-os linux --override-arch amd64 copy --quiet "docker://$src" "docker-archive:/images/$n.tar:$ref" & \
  done; wait; ls -la /images; [ "$(ls /images | wc -l)" = 6 ]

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

# Node: the default (setup's node-version), Node 24 (platform-node) and the minimum.
RUN set -eux; \
  v24="$(curl -fsSL https://nodejs.org/dist/latest-v${NODE_24}.x/SHASUMS256.txt | grep -o 'node-v[0-9.]*-linux-x64.tar.xz' | head -1 | sed 's/node-v\(.*\)-linux-x64.tar.xz/\1/')"; \
  for v in "$NODE_VERSION" "$NODE_MINIMUM" "$v24"; do \
    curl -fsSL "https://nodejs.org/dist/v$v/node-v$v-linux-x64.tar.xz" | tar -xJ -C /opt; \
    mv "/opt/node-v$v-linux-x64" "/opt/node-$v"; \
  done; \
  ln -s "/opt/node-$v24" /opt/node-24; \
  ln -s "/opt/node-$NODE_MINIMUM" /opt/node-minimum; \
  ln -s "/opt/node-$NODE_VERSION" /opt/node-default
ENV PATH=/opt/node-default/bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# pnpm (package.json packageManager), Deno and Bun.
RUN set -eux; \
  npm install --global --no-fund --no-audit --loglevel=error "pnpm@$PNPM_VERSION"; \
  ln -s /opt/node-default/bin/pnpm /usr/local/bin/pnpm; ln -s /opt/node-default/bin/pnpx /usr/local/bin/pnpx; \
  curl -fsSL -o /tmp/deno.zip "https://github.com/denoland/deno/releases/download/$DENO_VERSION/deno-x86_64-unknown-linux-gnu.zip"; \
  unzip -q /tmp/deno.zip -d /usr/local/bin; \
  curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"; \
  unzip -q /tmp/bun.zip -d /tmp; mv /tmp/bun-linux-x64/bun /usr/local/bin/bun; ln -s bun /usr/local/bin/bunx; \
  rm -rf /tmp/*.zip /tmp/bun-linux-x64; deno --version; bun --version; pnpm --version

RUN useradd --create-home --uid 1001 --shell /bin/bash --groups docker,sudo runner \
  && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner \
  && mkdir -p /workspace /ms-playwright && chown runner:runner /workspace /ms-playwright

# Playwright's Chromium and its system dependencies (the Browser job installs them again; it finds them).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx --yes "playwright@$PLAYWRIGHT_VERSION" install --with-deps chromium \
  && chown -R runner:runner /ms-playwright && rm -rf /var/lib/apt/lists/* /root/.npm

# Rust: packages/tools/dprint/rust-toolchain.toml.
USER runner
RUN set -eu; \
  installer="$(mktemp -d)/rustup-init"; \
  curl --proto '=https' --tlsv1.2 -fsS -o "$installer" \
    https://static.rust-lang.org/rustup/archive/1.29.0/x86_64-unknown-linux-gnu/rustup-init; \
  printf '%s  %s\n' '4acc9acc76d5079515b46346a485974457b5a79893cfb01112423c89aeb5aa10' "$installer" | sha256sum --check --strict; \
  chmod +x "$installer"; \
  "$installer" -y --no-modify-path --default-toolchain none; \
  rm "$installer"; rmdir "${installer%/*}"; \
  /home/runner/.cargo/bin/rustup toolchain install "$RUST_VERSION" --profile minimal --component rustfmt --target wasm32-unknown-unknown \
  && /home/runner/.cargo/bin/rustup default "$RUST_VERSION"
USER root

COPY --from=docker.io/cloudflare/sandbox:1.0.0 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=test-images /images /opt/test-images

# Effect's dependencies, from its lockfile alone: `pnpm fetch` fills the store, and a
# job's `pnpm install --offline --frozen-lockfile --store-dir /opt/pnpm-store` links
# from it (btrfs reflinks on Cloudflare: the store and /workspace share a filesystem).
RUN mkdir -p /opt/pnpm-store /tmp/lockfile && chown runner:runner /opt/pnpm-store /tmp/lockfile
COPY --chown=runner:runner pnpm-lock.yaml pnpm-workspace.yaml /tmp/lockfile/
COPY --chown=runner:runner patches /tmp/lockfile/patches
USER runner
RUN cd /tmp/lockfile && HOME=/home/runner pnpm fetch --store-dir /opt/pnpm-store --reporter=append-only >/tmp/lockfile/fetch.log 2>&1 \
  || { tail -c 4000 /tmp/lockfile/fetch.log; exit 1; }; tail -3 /tmp/lockfile/fetch.log; du -sh /opt/pnpm-store
USER root
RUN rm -rf /tmp/lockfile /home/runner/.cache/pnpm

WORKDIR /workspace
CMD ["sleep", "infinity"]
