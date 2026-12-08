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

rm -rf "$OUT_DIR"

# Build using the web target so hosts can initialize explicitly via
# initSync({ module }) (Cloudflare Workers static .wasm imports) or via the
# generated self-contained inline.js loader (browsers, Capacitor, Electrobun,
# Node, and Bun).
wasm-pack build crates/tearleads-wasm \
  --target web \
  --release \
  --out-dir "$OUT_DIR" \
  --out-name tearleads_wasm \
  --no-pack

WASM_FILE="$OUT_DIR/tearleads_wasm_bg.wasm"
if ! command -v wasm-opt >/dev/null 2>&1; then
  echo "error: wasm-opt (binaryen) is required to build tearleads-core WASM" >&2
  exit 1
fi
wasm-opt -Oz --enable-bulk-memory --enable-bulk-memory-opt --enable-nontrapping-float-to-int "$WASM_FILE" -o "$WASM_FILE"

raw_bytes=$(wc -c < "$WASM_FILE" | tr -d ' ')
gzip_bytes=$(gzip -c "$WASM_FILE" | wc -c | tr -d ' ')
max_gzip_bytes="${TEARLEADS_WASM_MAX_GZIP_BYTES:-600000}"
if [ "$gzip_bytes" -gt "$max_gzip_bytes" ]; then
  rm -rf "$OUT_DIR"
  echo "error: tearleads_wasm_bg.wasm gzip size (${gzip_bytes}B) exceeds budget (${max_gzip_bytes}B)" >&2
  exit 1
fi

bun "$PKG_ROOT/scripts/emitInlineWasm.ts"

echo "Built tearleads_wasm_bg.wasm: raw=${raw_bytes}B gzip=${gzip_bytes}B (budget=${max_gzip_bytes}B)"
