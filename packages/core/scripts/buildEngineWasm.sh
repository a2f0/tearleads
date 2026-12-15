#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"

OUT_DIR="$PKG_ROOT/pkg/engine"
WASM_FILE="$OUT_DIR/tearleads_engine_wasm.wasm"

if [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]; then
  if [ -f "$WASM_FILE" ]; then
    echo "Using prebuilt tearleads-engine-wasm in $OUT_DIR"
    exit 0
  fi
  echo "error: TEARLEADS_CORE_USE_PREBUILT_WASM is set but prebuilt $WASM_FILE is missing" >&2
  exit 1
fi

# Compile tearleads-engine-wasm to wasm32-wasip1 so loro-internal builds with
# pure C-ABI imports (tearleads_host + minimal wasi_snapshot_preview1) and zero
# wasm-bindgen / js-sys glue.
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
US=$'\x1f'
if [ -n "${CARGO_ENCODED_RUSTFLAGS:-}" ]; then
  ENCODED_FLAGS="${CARGO_ENCODED_RUSTFLAGS}${US}"
elif [ -n "${RUSTFLAGS:-}" ]; then
  ENCODED_FLAGS=""
  read -r -a EXISTING_RUSTFLAGS <<< "$RUSTFLAGS"
  for flag in "${EXISTING_RUSTFLAGS[@]}"; do
    ENCODED_FLAGS="${ENCODED_FLAGS}${flag}${US}"
  done
else
  ENCODED_FLAGS=""
fi
ENCODED_FLAGS="${ENCODED_FLAGS}--remap-path-prefix=${CARGO_HOME_DIR}=/cargo${US}--remap-path-prefix=${PKG_ROOT}=."
CARGO_ENCODED_RUSTFLAGS="$ENCODED_FLAGS" cargo build --locked --release --target wasm32-wasip1 -p tearleads-engine-wasm

TARGET_DIR="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
BUILT_WASM="$TARGET_DIR/wasm32-wasip1/release/tearleads_engine_wasm.wasm"
if [ ! -f "$BUILT_WASM" ]; then
  echo "error: expected built WASM module at $BUILT_WASM" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
cp "$BUILT_WASM" "$WASM_FILE"

if ! command -v wasm-opt >/dev/null 2>&1; then
  echo "error: wasm-opt (binaryen) is required to build tearleads-engine-wasm" >&2
  exit 1
fi
wasm-opt -Oz \
  --converge \
  --one-caller-inline-max-function-size=10 \
  --merge-similar-functions \
  --reorder-functions \
  --strip-producers \
  --enable-bulk-memory \
  --enable-bulk-memory-opt \
  --enable-nontrapping-float-to-int \
  "$WASM_FILE" -o "$WASM_FILE"

raw_bytes=$(wc -c < "$WASM_FILE" | tr -d ' ')
gzip_bytes=$(gzip -c "$WASM_FILE" | wc -c | tr -d ' ')
# Engine WASM budget (2,430,000B): raised from 2,415,000B (#3840) when adding
# coded-404 document purge recovery (`step_doc_purge`), shared-org stale group
# rotation (`shared_org_rotation`), two-level group grant carry, birth-manifest
# conflict adoption, and read-only `409 update_id_conflict` recovery pull.
max_gzip_bytes="${TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES:-2430000}"
if [ "$gzip_bytes" -gt "$max_gzip_bytes" ]; then
  rm -f "$WASM_FILE"
  echo "error: tearleads_engine_wasm.wasm gzip size (${gzip_bytes}B) exceeds budget (${max_gzip_bytes}B)" >&2
  exit 1
fi

echo "Built tearleads_engine_wasm.wasm: raw=${raw_bytes}B gzip=${gzip_bytes}B (budget=${max_gzip_bytes}B)"
