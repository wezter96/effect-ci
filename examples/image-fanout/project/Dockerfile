# The project's CI image: tools, plus every package its lockfile names, fetched
# into a store. The image is named after this file and the files it copies, so
# a lockfile change builds a new image and an unchanged one reuses it.
FROM node:24-trixie-slim

RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global --no-fund --no-audit pnpm@12.10.0

COPY --from=docker.io/cloudflare/sandbox:1.0.0 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

# pnpm fetch reads only the lockfile: no package.json, no source.
WORKDIR /prefetch
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --store-dir /pnpm-store && rm -rf /prefetch

WORKDIR /workspace
CMD ["sleep", "infinity"]
