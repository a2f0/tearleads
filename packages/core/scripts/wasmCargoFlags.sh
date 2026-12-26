# shellcheck shell=bash

# Fail closed if a caller requests both an OSS (`--no-default-features`) build
# and prebuilt artifacts, since prebuilt bundles may include hosted billing.
reject_oss_prebuilt_conflict() {
  if [ -n "${TEARLEADS_CORE_OSS:-}" ] && [ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]; then
    echo "error: TEARLEADS_CORE_OSS cannot be combined with TEARLEADS_CORE_USE_PREBUILT_WASM" >&2
    exit 1
  fi
}

# Run `cargo build --locked --release "$@"` with `\x1f`-delimited path remapping
# (`CARGO_ENCODED_RUSTFLAGS`) so shipped WASM `.data` sections never leak
# developer home paths, and pass `--no-default-features` when
# `TEARLEADS_CORE_OSS` is set. Expects `PKG_ROOT` to be set by the caller.
wasm_cargo_build() {
  local cargo_home_dir="${CARGO_HOME:-$HOME/.cargo}"
  local us=$'\x1f'
  local encoded_flags=""
  if [ -n "${CARGO_ENCODED_RUSTFLAGS:-}" ]; then
    encoded_flags="${CARGO_ENCODED_RUSTFLAGS}${us}"
  elif [ -n "${RUSTFLAGS:-}" ]; then
    local existing_rustflags=()
    read -r -a existing_rustflags <<< "$RUSTFLAGS"
    local flag
    for flag in "${existing_rustflags[@]}"; do
      encoded_flags="${encoded_flags}${flag}${us}"
    done
  fi
  encoded_flags="${encoded_flags}--remap-path-prefix=${cargo_home_dir}=/cargo${us}--remap-path-prefix=${PKG_ROOT}=."
  # Shipped WASM builds already require bulk-memory (`--enable-bulk-memory`).
  # Lowering LLVM's inline store-unroll thresholds emits a single `memory.copy` /
  # `memory.fill` instead of multi-store sequences for 12–64 byte struct and
  # error moves (`String`, `Vec`, `Result<_, SyncError>`, `Result<_, RepoError>`),
  # cutting ~150 KB gzip on engine WASM and ~27 KB gzip on core WASM while
  # improving cold-init compile latency.
  encoded_flags="${encoded_flags}${us}-C${us}llvm-args=--max-store-memcpy=1${us}-C${us}llvm-args=--max-store-memmove=1${us}-C${us}llvm-args=--max-store-memset=1"

  local feature_args=()
  if [ -n "${TEARLEADS_CORE_OSS:-}" ]; then
    feature_args=(--no-default-features)
  fi
  CARGO_ENCODED_RUSTFLAGS="$encoded_flags" cargo build --locked --release "$@" "${feature_args[@]+"${feature_args[@]}"}"
}

# Verify a built WASM module fits within its gzip budget, deleting it on
# failure, and print the measured raw and gzip sizes.
check_wasm_gzip_budget() {
  local wasm_file="$1" max_gzip_bytes="$2"
  local name="${wasm_file#"$PKG_ROOT/pkg/"}" raw_bytes gzip_bytes
  raw_bytes=$(wc -c < "$wasm_file" | tr -d ' ')
  gzip_bytes=$(gzip -c "$wasm_file" | wc -c | tr -d ' ')
  if [ "$gzip_bytes" -gt "$max_gzip_bytes" ]; then
    rm -f "$wasm_file"
    echo "error: $name gzip size (${gzip_bytes}B) exceeds budget (${max_gzip_bytes}B)" >&2
    exit 1
  fi
  echo "Built $name: raw=${raw_bytes}B gzip=${gzip_bytes}B (budget=${max_gzip_bytes}B)"
}

# Reorder WASM functions by similarity twice so gzip's 32 KiB window shares
# repeated instruction sequences across adjacent functions.
order_wasm_functions() {
  local wasm_file="$1"
  shift
  for _ in 1 2; do
    bun "$PKG_ROOT/scripts/wasmFunctionOrder.ts" "$wasm_file"
    wasm-opt \
      --optimize-level=2 \
      --shrink-level=2 \
      --reorder-functions-by-name \
      --strip-debug \
      "$@" \
      "$wasm_file" -o "$wasm_file"
  done
}
