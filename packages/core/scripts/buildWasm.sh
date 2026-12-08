#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"

OUT_DIR="$PKG_ROOT/pkg"

if [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ] &&
  [ -f "$OUT_DIR/inline.js" ] &&
  [ -f "$OUT_DIR/syncGlue.js" ] &&
  [ -f "$OUT_DIR/tearleads_wasm.js" ] &&
  [ -f "$OUT_DIR/tearleads_wasm_bg.wasm" ]; then
  echo "Using prebuilt tearleads-core WASM in $OUT_DIR"
  exit 0
fi

# Remove all top-level WASM/JS files (including any stale legacy wasm-pack
# outputs like `.d.ts` or `package.json`) while preserving `$OUT_DIR/native`.
if [ -d "$OUT_DIR" ]; then
  find "$OUT_DIR" -maxdepth 1 -type f -delete
fi

# Compile the minimal 6-symbol `extern "C"` WASM boundary directly without
# `wasm-bindgen` or `wasm-pack`, then optimize with `wasm-opt -Oz` and emit
# `syncGlue.js`, `tearleads_wasm.js`, and the self-contained `inline.js`
# loader (browsers, Capacitor, Electrobun, Node, Bun; Cloudflare Workers
# import `syncGlue.js` + `tearleads_wasm_bg.wasm` statically).
cargo build --locked --release --target wasm32-unknown-unknown -p tearleads-wasm

TARGET_DIR="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
BUILT_WASM="$TARGET_DIR/wasm32-unknown-unknown/release/tearleads_wasm.wasm"
if [ ! -f "$BUILT_WASM" ]; then
  echo "error: expected built WASM module at $BUILT_WASM" >&2
  exit 1
fi

WASM_FILE="$OUT_DIR/tearleads_wasm_bg.wasm"
mkdir -p "$OUT_DIR"
cp "$BUILT_WASM" "$WASM_FILE"

if ! command -v wasm-opt >/dev/null 2>&1; then
  echo "error: wasm-opt (binaryen) is required to build tearleads-core WASM" >&2
  exit 1
fi
wasm-opt -Oz --enable-bulk-memory --enable-bulk-memory-opt --enable-nontrapping-float-to-int "$WASM_FILE" -o "$WASM_FILE"

raw_bytes=$(wc -c < "$WASM_FILE" | tr -d ' ')
gzip_bytes=$(gzip -c "$WASM_FILE" | wc -c | tr -d ' ')
max_gzip_bytes="${TEARLEADS_WASM_MAX_GZIP_BYTES:-600000}"
if [ "$gzip_bytes" -gt "$max_gzip_bytes" ]; then
  find "$OUT_DIR" -maxdepth 1 -type f -delete
  echo "error: tearleads_wasm_bg.wasm gzip size (${gzip_bytes}B) exceeds budget (${max_gzip_bytes}B)" >&2
  exit 1
fi

bun "$PKG_ROOT/scripts/emitInlineWasm.ts"

echo "Built tearleads_wasm_bg.wasm: raw=${raw_bytes}B gzip=${gzip_bytes}B (budget=${max_gzip_bytes}B)"
