#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"
# shellcheck source=packages/core/scripts/wasmCargoFlags.sh
. "$PKG_ROOT/scripts/wasmCargoFlags.sh"
reject_oss_prebuilt_conflict

# What people download: the app, the npm package, and nearly all tests.
APP_DIR="$PKG_ROOT/pkg/engine"
# The same engine with `dev-services`: for the demo, the development server, and the
# tests of what only this file has.
DEV_DIR="$PKG_ROOT/pkg/engine-dev"
WASM_NAME="tearleads_engine_wasm.wasm"

MODE="${1:-all}"
case "$MODE" in
  app | dev | all) ;;
  *)
    echo "error: expected build mode app, dev, or all (got: $MODE)" >&2
    exit 1
    ;;
esac

# Desktop release lanes stage only `pkg/engine/` under prebuilt mode; CI's
# `core-wasm` artifacts carry all of `pkg/`, including `pkg/engine-dev/`.
if [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]; then
  if [ "$MODE" = "dev" ]; then
    if [ -f "$DEV_DIR/$WASM_NAME" ]; then
      echo "Using prebuilt dev tearleads-engine-wasm in $DEV_DIR"
      exit 0
    fi
    echo "error: TEARLEADS_CORE_USE_PREBUILT_WASM is set but prebuilt $DEV_DIR/$WASM_NAME is missing" >&2
    exit 1
  fi
  if [ -f "$APP_DIR/$WASM_NAME" ]; then
    echo "Using prebuilt tearleads-engine-wasm in $APP_DIR"
    exit 0
  fi
  echo "error: TEARLEADS_CORE_USE_PREBUILT_WASM is set but prebuilt $APP_DIR/$WASM_NAME is missing" >&2
  exit 1
fi

if ! command -v wasm-opt >/dev/null 2>&1; then
  echo "error: wasm-opt (binaryen) is required to build tearleads-engine-wasm" >&2
  exit 1
fi
features=(
  --enable-bulk-memory
  --enable-bulk-memory-opt
  --enable-nontrapping-float-to-int
)
# `--low-memory-unused` folds an added constant into the offset of a load or
# store (~12 KB of gzip). It relies on the memory layout that is checked below.
# `--reorder-functions` puts the most called functions first, where a call names
# them in one byte and wasmFunctionOrder.ts leaves them (~10 KB). `--dealign`
# clears the alignment hints of loads and stores, which change no result, so that
# equal code has equal bytes (~15 KB).
size_options=(
  --low-memory-unused
  --one-caller-inline-max-function-size=10
  --reorder-functions
  --dealign
)

# Compiles tearleads-engine-wasm to wasm32-wasip1 so loro-internal builds with
# pure C-ABI imports (tearleads_host + minimal wasi_snapshot_preview1) and zero
# wasm-bindgen / js-sys glue. The first argument is the directory of the file, the
# second its limit after gzip, and the rest goes to cargo.
build_engine() {
  local wasm_file="$1/$WASM_NAME" max_gzip_bytes="$2"
  mkdir -p "$1"
  shift 2
  wasm_cargo_build --target wasm32-wasip1 -p tearleads-engine-wasm "$@"
  local built_wasm="${CARGO_TARGET_DIR:-$PKG_ROOT/target}/wasm32-wasip1/release/$WASM_NAME"
  if [ ! -f "$built_wasm" ]; then
    echo "error: expected built WASM module at $built_wasm" >&2
    exit 1
  fi
  bun "$PKG_ROOT/scripts/wasmMemoryLayout.ts" "$built_wasm"
  cp "$built_wasm" "$wasm_file"
  # Rust links the code that prints the frames of a backtrace, though there are
  # none on WebAssembly (~10 KB of gzip).
  bun "$PKG_ROOT/scripts/wasmBacktracePrinter.ts" "$wasm_file"
  wasm-opt -Oz \
    --converge \
    --merge-similar-functions \
    "${size_options[@]}" \
    --strip-debug \
    --strip-producers \
    "${features[@]}" \
    "$wasm_file" -o "$wasm_file"
  # LLVM's blocks and branches stay as they are above. `--rereloop` builds each
  # function's control flow again from its basic blocks, which `--flatten` lays
  # open, and drops blocks and jumps that say the same twice. The first round
  # saves ~9 KB of gzip and the second ~4 KB; a third saves nothing. Of that,
  # ~3 KB come from the second `-Oz`: it finds more in code that the first has
  # tidied. The rounds need code that is small already: in place of the pass
  # above, they add ~8 KB.
  for _ in 1 2; do
    wasm-opt \
      --flatten \
      --rereloop \
      -Oz -Oz \
      --merge-similar-functions \
      "${size_options[@]}" \
      "${features[@]}" \
      "$wasm_file" -o "$wasm_file"
  done
  # Lay similar functions out next to each other: gzip only finds repeats inside
  # a 32 KiB window, so near-copies of one function cost little when adjacent and
  # full price when apart (~230 KB of gzip on tearleads_engine_wasm.wasm compared
  # with call-graph order). wasmFunctionOrder.ts names every function by its new
  # position and wasm-opt sorts by that name, which changes only their order.
  # The levels run no pass: they let the writer keep values on the stack that
  # reading the module back spilled into locals. A second round gains ~1.3 KB:
  # calls hold function numbers, so the first changes the bytes that it compared.
  order_wasm_functions "$wasm_file" "${features[@]}"

  check_wasm_gzip_budget "$wasm_file" "$max_gzip_bytes"
}

# Engine WASM budget (2,445,000B): raised from 2,430,000B (#3959, combined with
# #4031 session renewal and #4032 sync requeue) when adding verified epoch-1
# container create adoption, savepoint-atomic tombstone create reconciliation,
# adoption cycle-breaking, per-intent retry backoff, and parent-lane widening.
# Later raised to 2,460,000B, then lowered to 2,458,500B (#4060) when binary
# host_sql_exec/host_blob_op frames replaced the JSON + base64 codec, and to
# 2,408,000B (#4060) when functions were laid out by wasmFunctionOrder.ts.
# Raised to 2,420,000B (#3771) when adding `transparency_log_pins` canonical
# checkpoint parsing and `.tbu` v19 security-anchor merge to the engine, to
# 2,430,000B (#4643) for oplog-native blame, field/row history, and tombstone
# Protobuf RPCs, to 2,442,000B (#4643) for cryptographic PeerClaim authorship
# binding, tamper-resistant oplog fallback, restore signing, and own-device
# label caching, to 2,512,000B (#4681) for identity transparency enforcement
# (`ed25519-dalek` + RFC 9162 + tape-replay pin/incident durability), to
# 2,528,000B (#4643) for schema v40 cross-surface blob/container verified
# provenance tables, sync persistence hooks, and `ListBlobAttribution`/
# `ListContainerAttribution` Protobuf RPCs, to 2,578,000B (#3771) when
# wiring full multi-route client transparency verification (all classified
# routes, canonical leaf extractors, overflow inclusion / concurrent
# consistency follow-ups, and attribution coordinates), and to 2,635,000B
# (#4643) for Phase 5 `document_content_head` live-sync extraction,
# strict-witnessed `.tlproof` v1 export & offline verification (Loro replay +
# `PeerClaim` + earliest-span attribution), and `VerifyProvenanceBundle` /
# `ExportDocumentProvenance` Protobuf RPCs.
if [ "$MODE" = "app" ] || [ "$MODE" = "all" ]; then
  build_engine "$APP_DIR" "${TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES:-2635000}"
fi
# Not what people download to work with, so its limit is its own: the app
# budget plus ~83 KB for `dev-services` (`EngineVfsService` and syncable local
# Continuity seeding), so fixes can use the headroom freed in the app engine
# without failing here.
if [ "$MODE" = "dev" ] || [ "$MODE" = "all" ]; then
  build_engine "$DEV_DIR" "${TEARLEADS_DEV_ENGINE_WASM_MAX_GZIP_BYTES:-2718000}" --features dev-services
fi
