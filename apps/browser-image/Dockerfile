# Real-Chrome browser runtime for self-hosted Browser Use.
#
# Deliberately NOT based on `mcr.microsoft.com/playwright` (3.55 GB: Chromium + Firefox +
# WebKit + two OS layers). This image installs exactly one engine — Chrome for Testing, the
# Google-signed build of desktop Chrome — plus the fonts, font-alias rules, CA roots and
# (optional) virtual display a real overseas / multilingual site needs.
#
# Why Chrome for Testing rather than the Playwright Chromium build: Chromium is missing the
# proprietary H.264/AAC decoders (video pages render as a black frame), and its binary
# carries a Chromium-flavoured UA. Chrome for Testing is the same binary Google ships as
# Chrome stable, versioned and downloadable by content, so the version below is pinned and
# its zip is checked against a pinned SHA-256 before it is unpacked.
#
# `playwright-core` stays installed: the control plane drives this browser over CDP with the
# same driver build, and having it in the image keeps that pairing explicit. The entrypoint
# launches `/opt/chrome/chrome` directly — it no longer resolves `chromium.executablePath()`
# because the engine is no longer a Playwright download.
#
# Build from the repository root so the COPY paths resolve:
#   docker build -f apps/browser-image/Dockerfile -t secondloop-browser-image:dev .
#
# Run as a non-root user with the security baseline the Skill sandbox also uses:
#   docker run --rm -p 127.0.0.1::9223 \
#     --cap-drop ALL --security-opt no-new-privileges:true --shm-size 512m \
#     secondloop-browser-image:dev
#
# Desktop mode (real window on an in-container Xvfb, no headless marker):
#   docker run ... -e BROWSER_MODE=headful secondloop-browser-image:dev
FROM node:22.19-bookworm-slim

# `docker build` supplies TARGETARCH (amd64 on Intel/AMD, arm64 on Apple silicon), so one
# Dockerfile serves both platforms. The per-platform digest is pinned below.
ARG TARGETARCH

# Chrome for Testing, pinned. 159.0.8154.112 = Stable at the time of writing; the SHA-256
# values are those of the official zips published at
# https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json
# (`chrome-linux64.zip` and `chrome-linux-arm64.zip`). Bump both together — a version bump
# without its digest fails closed at build time, which is the point.
ARG CHROME_VERSION=159.0.8154.112
ARG CHROME_SHA256_LINUX64=6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb
ARG CHROME_SHA256_LINUX_ARM64=e843c235a8544e90d5db31d8113d49b3cffc40e57e3701280791a455c2994b5d

ENV DEBIAN_FRONTEND=noninteractive
# Where the pinned Chrome lives. The entrypoint reads this path (never a Playwright lookup),
# so anything that launches the image knows exactly which binary is being driven.
ENV SECONDLOOP_CHROME_PATH=/opt/chrome/chrome

# Runtime libraries. This is the `deb.deps` list shipped inside the Chrome for Testing zip,
# minus the packages only the .deb wrapper needs (wget, xdg-utils, gtk) — the zip's binary
# itself needs the X, NSS, audio, GBM and Vulkan libraries listed here. `xvfb` backs
# BROWSER_MODE=headful; `fontconfig` is what applies the alias rules below.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        unzip \
        xvfb \
        fontconfig \
        fonts-liberation \
        fonts-noto-cjk \
        libasound2 \
        libatk-bridge2.0-0 \
        libatk1.0-0 \
        libatspi2.0-0 \
        libcairo2 \
        libcups2 \
        libcurl4 \
        libdbus-1-3 \
        libexpat1 \
        libgbm1 \
        libglib2.0-0 \
        libnspr4 \
        libnss3 \
        libpango-1.0-0 \
        libudev1 \
        libvulkan1 \
        libx11-6 \
        libxcb1 \
        libxcomposite1 \
        libxdamage1 \
        libxext6 \
        libxfixes3 \
        libxkbcommon0 \
        libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

# Install the pinned Chrome. Downloading the zip (rather than adding Google's apt repo) keeps
# the version exact: an apt repo only ever serves "current stable", so the build would drift
# underneath a pinned Dockerfile. The digest check makes a swapped or truncated artifact a
# build failure instead of a silently different browser.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) platform=linux64; digest="${CHROME_SHA256_LINUX64}" ;; \
      arm64) platform=linux-arm64; digest="${CHROME_SHA256_LINUX_ARM64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/chrome.zip \
      "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/${platform}/chrome-${platform}.zip"; \
    echo "${digest}  /tmp/chrome.zip" | sha256sum -c -; \
    unzip -q /tmp/chrome.zip -d /opt; \
    mv "/opt/chrome-${platform}" /opt/chrome; \
    rm -rf /tmp/chrome.zip; \
    "${SECONDLOOP_CHROME_PATH}" --version

# Latin faces (`fonts-liberation`) and CJK faces (`fonts-noto-cjk`: Noto Sans CJK in Regular
# and Bold, Noto Serif CJK, Noto Sans Mono CJK) cover what the package ships. The rule file is
# what makes the *names real sites ask for* resolve to those faces instead of falling through
# to a default sans, which is what produced tofu and mismatched glyph metrics before.
COPY apps/browser-image/99-secondloop-aliases.conf /etc/fonts/conf.d/99-secondloop-aliases.conf
RUN fc-cache -fv >/dev/null && fc-list | wc -l

WORKDIR /opt/browser-image

# The CDP driver, kept for parity with the control plane's build. No browser download: the
# engine above is Chrome for Testing, not a Playwright artifact.
COPY apps/browser-image/package.json ./package.json
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force

COPY apps/browser-image/entrypoint.mjs apps/browser-image/egress-socks5.mjs ./

# The runtime user cannot be root (matches the Skill sandbox's CapDrop ALL + uid >= 10000).
# Only the profile dir is chowned: /opt/chrome and node_modules are world-readable (0755) as
# root, so recursively chowning them would duplicate hundreds of MB into a new layer for no
# functional gain. Xvfb (headful mode) creates /tmp/.X11-unix itself, and /tmp is world-writable.
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin browser \
    && mkdir -p /tmp/chrome-profile \
    && chown -R browser:browser /tmp/chrome-profile

USER browser

# 9223 is the in-container CDP forwarder (0.0.0.0); Chrome itself stays on 127.0.0.1:9222.
EXPOSE 9223

ENTRYPOINT ["node", "/opt/browser-image/entrypoint.mjs"]