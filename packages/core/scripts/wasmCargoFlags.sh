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

  local feature_args=()
  if [ -n "${TEARLEADS_CORE_OSS:-}" ]; then
    feature_args=(--no-default-features)
  fi
  CARGO_ENCODED_RUSTFLAGS="$encoded_flags" cargo build --locked --release "$@" "${feature_args[@]+"${feature_args[@]}"}"
}
