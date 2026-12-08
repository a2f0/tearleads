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
    ;;
  *)
    echo "error: unsupported OS for tearleads-native: $uname_s" >&2
    exit 1
    ;;
esac

if [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]; then
  if [ -f "$NATIVE_DIR/$LIB_NAME" ]; then
    echo "Using prebuilt tearleads-native library in $NATIVE_DIR/$LIB_NAME"
    exit 0
  fi
  if [ -f "$OUT_DIR/inline.js" ]; then
    echo "Skipping tearleads-native build under TEARLEADS_CORE_USE_PREBUILT_WASM ($LIB_NAME not present for this platform)"
    exit 0
  fi
fi

cargo build --release -p tearleads-native

TARGET_DIR="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
BUILT_LIB="$TARGET_DIR/release/$LIB_NAME"
if [ ! -f "$BUILT_LIB" ]; then
  echo "error: expected built native library at $BUILT_LIB" >&2
  exit 1
fi

mkdir -p "$NATIVE_DIR"
cp "$BUILT_LIB" "$NATIVE_DIR/$LIB_NAME"

size_bytes=$(wc -c < "$NATIVE_DIR/$LIB_NAME" | tr -d ' ')
echo "Built $LIB_NAME: raw=${size_bytes}B -> $NATIVE_DIR/$LIB_NAME"
