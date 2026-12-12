FROM rust:1.100.0-slim-trixie AS rust-toolchain

FROM node:24-trixie-slim AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*

FROM base AS deps
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY patches patches/
COPY cli/package.json cli/
COPY packages/cli-native-darwin-arm64/package.json packages/cli-native-darwin-arm64/
COPY packages/cli-native-darwin-x64/package.json packages/cli-native-darwin-x64/
COPY packages/cli-native-linux-arm64/package.json packages/cli-native-linux-arm64/
COPY packages/cli-native-linux-x64/package.json packages/cli-native-linux-x64/
COPY packages/cli-native-win32-arm64/package.json packages/cli-native-win32-arm64/
COPY packages/cli-native-win32-x64/package.json packages/cli-native-win32-x64/
COPY server/package.json server/
COPY server/resources server/resources/
COPY ui/package.json ui/
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/identity-core/package.json packages/identity-core/
COPY packages/run-intelligence-core/package.json packages/run-intelligence-core/
COPY packages/agent-runtime-utils/package.json packages/agent-runtime-utils/
COPY packages/agent-runtimes/claude-local/package.json packages/agent-runtimes/claude-local/
COPY packages/agent-runtimes/codex-local/package.json packages/agent-runtimes/codex-local/
COPY packages/agent-runtimes/cursor-local/package.json packages/agent-runtimes/cursor-local/
COPY packages/agent-runtimes/hermes-gateway/package.json packages/agent-runtimes/hermes-gateway/
COPY packages/agent-runtimes/openclaw-gateway/package.json packages/agent-runtimes/openclaw-gateway/
COPY packages/agent-runtimes/opencode-local/package.json packages/agent-runtimes/opencode-local/
COPY packages/agent-runtimes/pi-local/package.json packages/agent-runtimes/pi-local/

RUN pnpm install --frozen-lockfile

FROM deps AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential cmake libssl-dev pkg-config \
  && rm -rf /var/lib/apt/lists/*
COPY --from=rust-toolchain /usr/local/cargo /usr/local/cargo
COPY --from=rust-toolchain /usr/local/rustup /usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo \
  RUSTUP_HOME=/usr/local/rustup \
  PATH=/usr/local/cargo/bin:$PATH \
  CARGO_TARGET_DIR=/tmp/rudder-native-target \
  CARGO_BUILD_JOBS=2 \
  CARGO_PROFILE_DEV_DEBUG=0 \
  CARGO_INCREMENTAL=0
COPY . .
RUN pnpm --filter @rudderhq/ui build
RUN pnpm --filter @rudderhq/server... build
RUN test -f server/dist/index.js || (echo "ERROR: server build output missing" && exit 1)

FROM base AS production
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client \
  && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node --from=build /app /app
RUN node --input-type=module -e 'import { checkPackagedFoundationArtifacts, resolveFoundationTarget } from "./server/scripts/stage-native.mjs"; const target = resolveFoundationTarget(process.platform, process.arch); if (!target) throw new Error("Unsupported Rudder container architecture"); await checkPackagedFoundationArtifacts({ resourcesDir: "server/resources", targets: [target] });'
RUN npm install --global --omit=dev @anthropic-ai/claude-code@latest @openai/codex@latest opencode-ai \
  && mkdir -p /rudder \
  && chown node:node /rudder

ENV NODE_ENV=production \
  HOME=/rudder \
  HOST=0.0.0.0 \
  PORT=3100 \
  SERVE_UI=true \
  RUDDER_HOME=/rudder \
  RUDDER_INSTANCE_ID=default \
  RUDDER_CONFIG=/rudder/instances/default/config.json \
  RUDDER_DEPLOYMENT_MODE=authenticated \
  RUDDER_DEPLOYMENT_EXPOSURE=private

VOLUME ["/rudder"]
EXPOSE 3100

USER node
CMD ["node", "--import", "./server/node_modules/tsx/dist/loader.mjs", "server/dist/index.js"]
