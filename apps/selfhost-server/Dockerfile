# Control plane image for the self-hosted stack.
#
# Build context is the MONOREPO ROOT (docker/docker-compose.yml sets
# `context: ..` and `dockerfile: apps/selfhost-server/Dockerfile`), so every path
# below is relative to the repo root.
#
# Three stages:
#   deps    - prod-only dependency subtree of the server (what runs at runtime)
#   build   - full install + `bundle`, producing dist/server.js
#   runtime - the bundle, its externals from node_modules, non-root user
#
# The bundle (esbuild) inlines every @secondloop/* workspace package and most
# third-party code; only hono, @hono/*, inngest, postgres and drizzle-orm are
# left external (see the `bundle` script in package.json), so those are the only
# dependencies the runtime really resolves from node_modules.

# ---------------------------------------------------------------------------
# Base: Node 22 + the exact pnpm the repo pins (packageManager: pnpm@12.4.1).
# corepack reads that field from the root package.json at first `pnpm` call.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

# ---------------------------------------------------------------------------
# deps: install only the production dependencies the server needs at runtime.
# A pnpm workspace resolves every importer through the lockfile, so every
# workspace manifest must be present even for a filtered install.
# ---------------------------------------------------------------------------
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/selfhost-server/package.json apps/selfhost-server/
COPY apps/sandbox-image/package.json apps/sandbox-image/
COPY apps/web-ui/package.json apps/web-ui/
COPY packages/adapter-tests/package.json packages/adapter-tests/
COPY packages/adapters/selfhost/package.json packages/adapters/selfhost/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/skill-runner/package.json packages/skill-runner/
COPY packages/ui-canvas/package.json packages/ui-canvas/
# The ellipsis pulls in the workspace packages @secondloop/selfhost-server
# depends on (core, db, adapters-selfhost, skill-runner); --prod drops devDeps.
RUN pnpm install --prod --frozen-lockfile --filter "@secondloop/selfhost-server..."

# ---------------------------------------------------------------------------
# build: full install (needs the dev deps esbuild + typescript), then bundle.
# ---------------------------------------------------------------------------
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/selfhost-server/package.json apps/selfhost-server/
COPY apps/sandbox-image/package.json apps/sandbox-image/
COPY apps/web-ui/package.json apps/web-ui/
COPY packages/adapter-tests/package.json packages/adapter-tests/
COPY packages/adapters/selfhost/package.json packages/adapters/selfhost/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/skill-runner/package.json packages/skill-runner/
COPY packages/ui-canvas/package.json packages/ui-canvas/
# Source the bundle imports: the server plus every workspace package it pulls in
# (adapters-selfhost imports @secondloop/adapter-tests; skill-runner is imported
# by the server). esbuild resolves these through their "exports" -> src/index.ts.
COPY apps/selfhost-server/tsconfig.json apps/selfhost-server/
COPY apps/selfhost-server/src apps/selfhost-server/src
COPY packages/core/tsconfig.json packages/core/
COPY packages/core/src packages/core/src
COPY packages/db/tsconfig.json packages/db/
COPY packages/db/src packages/db/src
COPY packages/skill-runner/tsconfig.json packages/skill-runner/
COPY packages/skill-runner/src packages/skill-runner/src
COPY packages/adapter-tests/tsconfig.json packages/adapter-tests/
COPY packages/adapter-tests/src packages/adapter-tests/src
COPY packages/adapters/selfhost/tsconfig.json packages/adapters/selfhost/
COPY packages/adapters/selfhost/src packages/adapters/selfhost/src
# The SPA is served by this same process, so it is built here rather than shipped as a
# separate artifact. Without these the image starts cleanly and answers 404 on `/`.
COPY packages/ui-canvas/tsconfig.json packages/ui-canvas/
COPY packages/ui-canvas/src packages/ui-canvas/src
COPY apps/web-ui/tsconfig.json apps/web-ui/
COPY apps/web-ui/vite.config.ts apps/web-ui/
COPY apps/web-ui/index.html apps/web-ui/
COPY apps/web-ui/src apps/web-ui/src
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @secondloop/selfhost-server run bundle
RUN pnpm --filter @secondloop/web-ui run build

# ---------------------------------------------------------------------------
# runtime: node_modules from `deps` (prod subtree) + the built bundle.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    SECONDLOOP_PORT=3080
WORKDIR /app/apps/selfhost-server

# The SoM overlay rasteriser (@napi-rs/canvas) measures and draws `[eN]` chips with a system
# font. `node:22-bookworm-slim` ships no fonts, so `measureText` can return 0 and every chip
# renders blank (Issue #26 P1-6b). Install DejaVu + fontconfig so the rasteriser always has a
# real face; browser-som.ts additionally tries to register this DejaVu file explicitly.
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-dejavu-core fontconfig \
    && rm -rf /var/lib/apt/lists/*

# /app carries the workspace manifests (apps/selfhost-server/package.json has
# "type": "module", which Node needs to load dist/server.js as ESM) plus the
# prod node_modules tree; only the bundle is overlaid from the build stage.
COPY --from=deps /app /app
COPY --from=build /app/apps/selfhost-server/dist ./dist
# config.ts resolves webRoot to <repo>/apps/web-ui/dist, so the SPA must land there.
COPY --from=build /app/apps/web-ui/dist /app/apps/web-ui/dist
# config.ts resolves skillsRoot to <repo>/skills. Without it every dispatch silently
# substitutes the `missing-skill` stub and the skill never runs as written. The chmod is
# not cosmetic: a SKILL.md authored with a 0600 umask stays unreadable to the non-root
# runtime user, and `listSkills` swallows the resulting error, so the skill just vanishes
# from the palette with no diagnostic anywhere.
COPY skills /app/skills
RUN chmod -R a+rX /app/skills

# Compose mounts named volumes here; seeding the directories as `node` makes the
# fresh volumes inherit that ownership so the server can create workdirs/storage.
RUN mkdir -p /var/lib/secondloop/workdirs /var/lib/secondloop/storage \
    && chown -R node:node /var/lib/secondloop

USER node
EXPOSE 3080
CMD ["node", "dist/server.js"]
