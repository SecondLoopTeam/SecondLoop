# Minimal Chromium-only browser runtime for self-hosted Browser Use.
#
# Deliberately NOT based on `mcr.microsoft.com/playwright` (3.55 GB: Chromium + Firefox +
# WebKit + two OS layers). This image installs only the Chromium engine, drops the redundant
# headless-shell, and adds the fonts and CA roots a real overseas / multilingual site needs.
#
# Build from the repository root so the COPY paths resolve:
#   docker build -f apps/browser-image/Dockerfile -t secondloop-browser-image:dev .
#
# Run as a non-root user with the security baseline the Skill sandbox also uses:
#   docker run --rm -p 127.0.0.1::9223 \
#     --cap-drop ALL --security-opt no-new-privileges:true --shm-size 512m \
#     secondloop-browser-image:dev
FROM node:22.19-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
# Browsers land in a shared, world-readable path so the non-root runtime user can find them.
# `chromium.executablePath()` reads this at run time.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright

# Fonts (CJK + Latin) and CA roots: without them, Chinese/CJK pages render as tofu and TLS
# sites fail on a missing trust store.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        fonts-liberation \
        fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/browser-image

# Install the pinned driver first (cached layer), then only the Chromium engine plus its OS
# libraries. `--no-shell` skips the redundant chromium-headless-shell download; the entrypoint
# launches full Chromium with `--headless=new`.
COPY apps/browser-image/package.json ./package.json
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && npx playwright-core install --with-deps --no-shell chromium \
    && rm -rf /var/lib/apt/lists/*

COPY apps/browser-image/entrypoint.mjs ./entrypoint.mjs

# The runtime user cannot be root (matches the Skill sandbox's CapDrop ALL + uid >= 10000).
# Only the writable profile dir is chowned: the browser and node_modules trees are installed
# world-readable (0755) as root, so recursive-chowning them would duplicate hundreds of MB into
# a new layer for no functional gain.
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin browser \
    && mkdir -p /tmp/chrome-profile \
    && chown -R browser:browser /tmp/chrome-profile

USER browser

# 9223 is the in-container CDP forwarder (0.0.0.0); Chromium itself stays on 127.0.0.1:9222.
EXPOSE 9223

ENTRYPOINT ["node", "/opt/browser-image/entrypoint.mjs"]
