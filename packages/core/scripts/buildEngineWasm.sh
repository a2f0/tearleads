#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"
# shellcheck source=packages/core/scripts/wasmCargoFlags.sh
. "$PKG_ROOT/scripts/wasmCargoFlags.sh"
reject_oss_prebuilt_conflict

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
wasm_cargo_build --target wasm32-wasip1 -p tearleads-engine-wasm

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
features=(
  --enable-bulk-memory
  --enable-bulk-memory-opt
  --enable-nontrapping-float-to-int
)
wasm-opt -Oz \
  --converge \
  --one-caller-inline-max-function-size=10 \
  --merge-similar-functions \
  --strip-debug \
  --strip-producers \
  "${features[@]}" \
  "$WASM_FILE" -o "$WASM_FILE"
# Lay similar functions out next to each other: gzip only finds repeats inside
# a 32 KiB window, so near-copies of one function cost little when adjacent and
# full price when apart (~230 KB of gzip on tearleads_engine_wasm.wasm compared
# with call-graph order). wasmFunctionOrder.ts names every function by its new
# position and wasm-opt sorts by that name, which changes only their order.
# The levels run no pass: they let the writer keep values on the stack that
# reading the module back spilled into locals. A second round gains ~1.3 KB:
# calls hold function numbers, so the first changes the bytes that it compared.
for _ in 1 2; do
  bun "$PKG_ROOT/scripts/wasmFunctionOrder.ts" "$WASM_FILE"
  wasm-opt \
    --optimize-level=2 \
    --shrink-level=2 \
    --reorder-functions-by-name \
    --strip-debug \
    "${features[@]}" \
    "$WASM_FILE" -o "$WASM_FILE"
done

raw_bytes=$(wc -c < "$WASM_FILE" | tr -d ' ')
gzip_bytes=$(gzip -c "$WASM_FILE" | wc -c | tr -d ' ')
# Engine WASM budget (2,445,000B): raised from 2,430,000B (#3959, combined with
# #4031 session renewal and #4032 sync requeue) when adding verified epoch-1
# container create adoption, savepoint-atomic tombstone create reconciliation,
# adoption cycle-breaking, per-intent retry backoff, and parent-lane widening.
# Later raised to 2,460,000B, then lowered to 2,458,500B (#4060) when binary
# host_sql_exec/host_blob_op frames replaced the JSON + base64 codec, and to
# 2,408,000B (#4060) when functions were laid out by wasmFunctionOrder.ts. The
# later savings stay as headroom for the workflows #4060 moves into the engine.
max_gzip_bytes="${TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES:-2408000}"
if [ "$gzip_bytes" -gt "$max_gzip_bytes" ]; then
  rm -f "$WASM_FILE"
  echo "error: tearleads_engine_wasm.wasm gzip size (${gzip_bytes}B) exceeds budget (${max_gzip_bytes}B)" >&2
  exit 1
fi

echo "Built tearleads_engine_wasm.wasm: raw=${raw_bytes}B gzip=${gzip_bytes}B (budget=${max_gzip_bytes}B)"
