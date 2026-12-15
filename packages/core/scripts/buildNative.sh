#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"

OUT_DIR="$PKG_ROOT/pkg"
NATIVE_DIR="$OUT_DIR/native"

uname_s="$(uname -s)"
case "$uname_s" in
  Darwin)
    LIB_NAME="libtearleads_native.dylib"
    ;;
  Linux)
    LIB_NAME="libtearleads_native.so"
    ;;
  MINGW* | MSYS* | CYGWIN*)
    LIB_NAME="tearleads_native.dll"
    # Statically link the MSVC CRT so tearleads_native.dll loads on clean
    # Windows installs without requiring a separate Visual C++ Redistributable.
    export RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }-C target-feature=+crt-static"
    ;;
  *)
    echo "error: unsupported OS for tearleads-native: $uname_s" >&2
    exit 1
    ;;
esac

if [ -n "${TEARLEADS_CORE_OSS:-}" ] && [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]; then
  echo "error: TEARLEADS_CORE_OSS cannot be combined with TEARLEADS_CORE_USE_PREBUILT_WASM" >&2
  exit 1
fi

if [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]; then
  if [ -f "$NATIVE_DIR/$LIB_NAME" ]; then
    echo "Using prebuilt tearleads-native library in $NATIVE_DIR/$LIB_NAME"
    exit 0
  fi
  # WASM-only lanes (such as web E2E, lint, and macOS purchase bridges) set
  # `TEARLEADS_CORE_USE_PREBUILT_WASM=1` without installing Rust and consume
  # only `pkg/inline.js`. Desktop release lanes (Linux Docker in
  # `packages/app-electrobun/scripts/linuxRelease.Dockerfile` and Windows CI in
  # `.github/workflows/electrobun-windows.yml`) build `$LIB_NAME` and set
  # `TEARLEADS_CORE_REQUIRE_NATIVE=1`; CLI test lanes also fail loudly on load
  # if `$LIB_NAME` is absent.
  if [ -z "${TEARLEADS_CORE_REQUIRE_NATIVE:-}" ] && [ -f "$OUT_DIR/inline.js" ]; then
    echo "Skipping tearleads-native build under TEARLEADS_CORE_USE_PREBUILT_WASM ($LIB_NAME not present; WASM-only lane)"
    exit 0
  fi
  echo "error: TEARLEADS_CORE_USE_PREBUILT_WASM is set but prebuilt $NATIVE_DIR/$LIB_NAME is missing" >&2
  exit 1
fi

CARGO_FEATURE_ARGS=()
if [ -n "${TEARLEADS_CORE_OSS:-}" ]; then
  CARGO_FEATURE_ARGS=(--no-default-features)
fi
cargo build --locked --profile release-native -p tearleads-native "${CARGO_FEATURE_ARGS[@]+"${CARGO_FEATURE_ARGS[@]}"}"

TARGET_DIR="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
BUILT_LIB="$TARGET_DIR/release-native/$LIB_NAME"
if [ ! -f "$BUILT_LIB" ]; then
  echo "error: expected built native library at $BUILT_LIB" >&2
  exit 1
fi

mkdir -p "$NATIVE_DIR"
cp "$BUILT_LIB" "$NATIVE_DIR/$LIB_NAME"

size_bytes=$(wc -c < "$NATIVE_DIR/$LIB_NAME" | tr -d ' ')
echo "Built $LIB_NAME: raw=${size_bytes}B -> $NATIVE_DIR/$LIB_NAME"
