FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS bun
# Debian 12 (glibc 2.36) builds a linux/amd64 libtearleads_native.so compatible
# with Ubuntu 24.04 (glibc 2.39) and Linux desktops on glibc 2.36 or newer
# without needing a separate apt layer for gcc/libc6-dev.
FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS rust-builder

WORKDIR /workspace
COPY packages/core/Cargo.toml packages/core/Cargo.lock packages/core/native-abi.json packages/core/
COPY packages/core/crates packages/core/crates
COPY packages/core/proto packages/core/proto
COPY packages/core/scripts/buildNative.sh packages/core/scripts/buildNative.sh
RUN --mount=type=cache,id=tearleads-linux-x64-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=tearleads-linux-x64-cargo-git,target=/usr/local/cargo/git \
    --mount=type=cache,id=tearleads-linux-x64-cargo-target,target=/workspace/packages/core/target \
    bash packages/core/scripts/buildNative.sh

FROM ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip git build-essential file zstd procps \
    libgtk-3-0 libwebkit2gtk-4.1-0 libayatana-appindicator3-1 \
    libnss3 libasound2t64 libgbm1 libx11-dev libxres-dev xvfb xauth dbus-x11 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx
WORKDIR /workspace
COPY . .
COPY --from=rust-builder /workspace/packages/core/pkg/native/libtearleads_native.so /workspace/packages/core/pkg/native/libtearleads_native.so
RUN chmod -R a+rX /workspace
RUN bun install --frozen-lockfile
ARG RELEASE_TIER
ARG BUILD_GIT_SHA
# The DSNs and transparency trust manifest are public renderer configuration;
# no upload or signing credentials enter Docker.
ARG SENTRY_ELECTROBUN_PRODUCTION_DSN
ARG SENTRY_ELECTROBUN_STAGING_DSN
ARG BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON
# Reuse the platform-independent WASM bundles built on the host while requiring
# the linux/amd64 native shared library produced by rust-builder above.
ENV TEARLEADS_CORE_USE_PREBUILT_WASM=1
ENV TEARLEADS_CORE_REQUIRE_NATIVE=1
RUN --mount=type=cache,id=tearleads-linux-x64-hutch,target=/root/.hutch \
    bash packages/app-electrobun/scripts/buildLinuxNative.sh "$RELEASE_TIER"
CMD ["bash"]
