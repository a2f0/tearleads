#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"
# shellcheck source=packages/core/scripts/wasmCargoFlags.sh
. "$PKG_ROOT/scripts/wasmCargoFlags.sh"
reject_oss_prebuilt_conflict

OUT_DIR="$PKG_ROOT/pkg"
PAGE_OUT_DIR="$OUT_DIR/page"

if [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ] &&
  [ -f "$OUT_DIR/inline.js" ] &&
  [ -f "$OUT_DIR/syncGlue.js" ] &&
  [ -f "$OUT_DIR/tearleads_wasm.js" ] &&
  [ -f "$OUT_DIR/tearleads_wasm_bg.wasm" ] &&
  [ -f "$PAGE_OUT_DIR/inline.js" ] &&
  [ -f "$PAGE_OUT_DIR/tearleads_page_wasm_bg.wasm" ]; then
  echo "Using prebuilt tearleads-core WASM in $OUT_DIR"
  exit 0
fi

# Remove all top-level and page WASM/JS files (including any stale legacy
# wasm-pack outputs like `.d.ts` or `package.json`) while preserving
# `$OUT_DIR/native` and `$OUT_DIR/engine*`.
if [ -d "$OUT_DIR" ]; then
  find "$OUT_DIR" -maxdepth 1 -type f -delete
fi
if [ -d "$PAGE_OUT_DIR" ]; then
  find "$PAGE_OUT_DIR" -maxdepth 1 -type f -delete
fi

if ! command -v wasm-opt >/dev/null 2>&1; then
  echo "error: wasm-opt (binaryen) is required to build tearleads-core WASM" >&2
  exit 1
fi

TARGET_DIR="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
BUILT_WASM="$TARGET_DIR/wasm32-unknown-unknown/release/tearleads_wasm.wasm"
features=(
  --enable-bulk-memory
  --enable-bulk-memory-opt
  --enable-nontrapping-float-to-int
)

# Compile the minimal 6-symbol `extern "C"` WASM boundary directly without
# `wasm-bindgen` or `wasm-pack`, then optimize with `wasm-opt -Oz` and order
# similar functions adjacently for gzip's 32 KiB window.
build_wasm_variant() {
  local out_file="$1" max_gzip_bytes="$2"
  shift 2

  wasm_cargo_build --target wasm32-unknown-unknown -p tearleads-wasm "$@"
  if [ ! -f "$BUILT_WASM" ]; then
    echo "error: expected built WASM module at $BUILT_WASM" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$out_file")"
  bun "$PKG_ROOT/scripts/wasmMemoryLayout.ts" "$BUILT_WASM"
  cp "$BUILT_WASM" "$out_file"

  # Cap Binaryen one-caller inlining so `tearleads_wasm_dispatch` is not
  # collapsed into a single mega-function that defeats gzip's 32 KiB window.
  wasm-opt -Oz \
    --low-memory-unused \
    --one-caller-inline-max-function-size=20 \
    --reorder-functions \
    --dealign \
    "${features[@]}" \
    "$out_file" -o "$out_file"

  # Lay similar functions out next to each other, where gzip finds their shared
  # bytes. buildEngineWasm.sh explains these steps.
  order_wasm_functions "$out_file" "${features[@]}"

  check_wasm_gzip_budget "$out_file" "$max_gzip_bytes"
}

# Full core WASM: used by packages/api (Cloudflare Workers), Node, and Bun.
build_wasm_variant "$OUT_DIR/tearleads_wasm_bg.wasm" "${TEARLEADS_WASM_MAX_GZIP_BYTES:-540000}"

# Slim page-helpers WASM: browser and desktop/mobile renderer targets only
# (strips PQC, envelope, canonical JSON/signer, HMAC, streaming SHA-256,
# keying verification, transparency, non-State document projectors, and
# stateful ViewModel sessions so browsers avoid downloading unused server/test
# crypto).
build_wasm_variant "$PAGE_OUT_DIR/tearleads_page_wasm_bg.wasm" "${TEARLEADS_PAGE_WASM_MAX_GZIP_BYTES:-118000}" --features page-only

bun "$PKG_ROOT/scripts/emitInlineWasm.ts"
