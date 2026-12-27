# AEGIS gateway + settlement worker + console — TESTNET ONLY.
#
# One image, three deliverables, ONE Railway service and one URL:
#
#   /              the reviewer console (D4), static, from apps/console/dist
#   /intent/:ref   the console again — SPA deep link, handled by the gateway
#   /v1/*          the gateway API (D2)
#   /health        the Railway health check
#
# The gateway (D2) is the long-running server and is what the container starts.
# It also serves the console's built files; see apps/gateway/src/staticConsole.ts
# for the path constraints that go with holding signing keys in a process that
# also serves files.
#
# Phase 2: the settlement worker runs inside the gateway process when
# WORKER_SECRET is set. It can also run on its own from the same image:
#
#   node apps/worker/dist/cli.js            # forever
#   node apps/worker/dist/cli.js --once     # one pass
#
# SCALING: one replica. A second one is no longer a double-payment bug (the
# contract refuses a second settle()), but two workers sharing one fee account
# race on its sequence number and waste fees.

# ---------------------------------------------------------------- build stage

FROM node:24-alpine AS build

# Pinned to the `packageManager` field in package.json. Pinning it here as well
# means the image cannot drift onto a different pnpm than the lockfile was
# resolved with, even if that field is edited without a rebuild.
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@10.18.2 --activate

WORKDIR /app

# Manifests and the lockfile FIRST, so the install layer is reused on every
# build that does not change a dependency — which is most of them.
#
# Every workspace member's manifest has to be present before `pnpm install`, not
# just the two that get built: `--frozen-lockfile` verifies the lockfile against
# the whole workspace, and a missing member makes it fail as out of date.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/console/package.json      apps/console/
COPY apps/worker/package.json       apps/worker/
COPY apps/gateway/package.json      apps/gateway/
COPY apps/paid-api/package.json     apps/paid-api/
COPY packages/sdk/package.json      packages/sdk/
COPY packages/provider/package.json packages/provider/
COPY packages/bindings/package.json packages/bindings/
COPY packages/canonical/package.json packages/canonical/
COPY packages/receipt/package.json  packages/receipt/
COPY tools/verifier/package.json    tools/verifier/

# `--frozen-lockfile` is the point of the exercise: the build fails rather than
# silently resolving a different dependency graph than CI tested.
RUN pnpm install --frozen-lockfile

COPY . .

# ⚠️ The console's configuration is inlined at BUILD time, so it has to be here.
#
# Vite substitutes static `import.meta.env.VITE_*` accesses into the bundle when
# it compiles, and picks up any `VITE_`-prefixed variable already in the
# environment. Railway exposes service variables to the build, but only for the
# names a Dockerfile declares as ARG — an undeclared one is simply absent, and an
# absent required one produces a console that renders its configuration screen
# instead of evidence. Adding a `VITE_*` variable means adding it HERE too.
#
# The consequence, stated once: changing any of these needs a REBUILD, not a
# redeploy, which in a single-image deploy means a fresh image. DEPLOY.md §5.
#
# Declared after `COPY . .` on purpose — a changed value invalidates only the
# build layer below, never the `pnpm install` layer above it.
ARG VITE_STELLAR_RPC_URL
ARG VITE_STELLAR_NETWORK_PASSPHRASE
ARG VITE_CONTRACT_ID
ARG VITE_STELLAR_EXPERT_NETWORK
ARG VITE_USDC_SAC_ADDRESS
ARG VITE_HORIZON_URL
ARG VITE_SETTLEMENT_ACCOUNTS
ARG VITE_AEGIS_API_URL
ARG VITE_SAMPLE_INTENTS
ENV VITE_STELLAR_RPC_URL=$VITE_STELLAR_RPC_URL \
    VITE_STELLAR_NETWORK_PASSPHRASE=$VITE_STELLAR_NETWORK_PASSPHRASE \
    VITE_CONTRACT_ID=$VITE_CONTRACT_ID \
    VITE_STELLAR_EXPERT_NETWORK=$VITE_STELLAR_EXPERT_NETWORK \
    VITE_USDC_SAC_ADDRESS=$VITE_USDC_SAC_ADDRESS \
    VITE_HORIZON_URL=$VITE_HORIZON_URL \
    VITE_SETTLEMENT_ACCOUNTS=$VITE_SETTLEMENT_ACCOUNTS \
    VITE_AEGIS_API_URL=$VITE_AEGIS_API_URL \
    VITE_SAMPLE_INTENTS=$VITE_SAMPLE_INTENTS

# Build all three deliverables and THEIR DEPENDENCIES.
#
# The TRAILING dots are load-bearing. `--filter "<pkg>..."` selects the package
# plus everything it depends on; leading dots ("...<pkg>") would select its
# dependents instead. Getting this backwards still produces a green build and a
# container that dies at boot on a missing `packages/canonical/dist`.
#
# The closure this selects, verified against `pnpm list`:
#   @aegis/gateway, @aegis/worker, @aegis/console,
#   @aegis/bindings, @aegis/canonical
#
# `packages/bindings` is committed and generated offline from the contract wasm,
# so nothing in this build needs a Rust toolchain or the `stellar` CLI.
#
# Not `pnpm deploy`: pnpm 10 changed it to require `inject-workspace-packages`
# or `--legacy`, and the workspace is small enough that copying it whole is the
# cheaper correctness bet. Image size does not matter for this project.
RUN pnpm --filter "@aegis/gateway..." --filter "@aegis/console..." --filter "@aegis/paid-api..." build

# -------------------------------------------------------------- runtime stage

FROM node:24-alpine AS runtime

ENV NODE_ENV=production

# pnpm is kept in the runtime image on purpose. It is not needed to start the
# server — the CMD calls node directly — but it is what makes the one-off
# operator tasks possible from a Railway shell, notably the Drizzle migration:
#   pnpm --filter @aegis/gateway db:migrate
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

# COREPACK_HOME is set explicitly, and that is not incidental. Corepack caches
# the pnpm tarball under the HOME of whoever ran `prepare` — root, here — while
# the container runs as `node`. Left at the default, the cache would be
# invisible to the process that needs it and every `pnpm` invocation in a
# Railway shell would silently re-download pnpm from the network, which fails
# outright if egress to the npm registry is closed. Pinning the cache to a
# shared path and handing it to `node` makes the runtime image genuinely
# self-contained.
ENV COREPACK_HOME=/opt/corepack
RUN mkdir -p /pnpm /opt/corepack \
  && corepack enable \
  && corepack prepare pnpm@10.18.2 --activate \
  && chown -R node:node /pnpm /opt/corepack

WORKDIR /app

# The whole built workspace, including node_modules. pnpm's node_modules layout
# is relative symlinks into `/app/node_modules/.pnpm`, so it survives this copy
# intact only because the ENTIRE tree moves together and the path stays `/app`.
#
# This is also how `/app/apps/console/dist` reaches the runtime image, which is
# the directory — and the only directory — the gateway serves files from.
COPY --from=build --chown=node:node /app /app

# Unprivileged. The image holds signing keys at runtime; nothing here needs root.
USER node

# Documentation only — Railway injects $PORT and the server binds it. The
# gateway already listens on 0.0.0.0, which is what makes it reachable from
# outside the container.
EXPOSE 8080

# AEGIS_APP picks the server: gateway (default) or paid-api, the SOW 2 D2 sample
# paid API, run as a second Railway service from this same image.
CMD ["sh", "-c", "exec node apps/${AEGIS_APP:-gateway}/dist/server.js"]
