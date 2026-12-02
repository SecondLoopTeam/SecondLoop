# Minimal base sandbox image: Node 22.19+ plus the trusted skill-runner harness.
# Heavy audio/video/Python layers are built on top per locked vertical scenario.
#
# Build from the repository root, after bundling the harness:
#   pnpm -F @secondloop/sandbox-image run bundle
#   docker build -f apps/sandbox-image/Dockerfile -t secondloop-sandbox:<tag> .
FROM node:22.19-bookworm-slim

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin skill

# The harness lives outside /workspace so a Skill cannot rewrite its own supervisor.
WORKDIR /opt/secondloop

# pi-agent-core and pi-ai are ESM packages with their own dependency trees, so they are
# installed here rather than bundled. The harness itself is bundled to one file.
COPY apps/sandbox-image/package.json ./package.json
RUN npm install --omit=dev --ignore-scripts && npm cache clean --force
COPY apps/sandbox-image/dist/harness.js ./dist/harness.js

RUN mkdir -p /workspace/skill /workspace/input /workspace/output \
    && chown -R root:root /opt/secondloop /workspace/skill /workspace/input \
    && chown -R skill:skill /workspace/output

# /workspace/output is the only writable location the untrusted Skill gets.
USER skill

# Trusted harness entry: prepares /workspace, runs the untrusted Skill through the LLM
# proxy, then validates and collects only what manifest.json declares.
ENTRYPOINT ["node", "/opt/secondloop/dist/harness.js"]
