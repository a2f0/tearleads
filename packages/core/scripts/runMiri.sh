#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"

MIRI_TOOLCHAIN="${MIRI_TOOLCHAIN:-nightly-2026-08-21}"
MIRI_TARGET_DIR="${MIRI_TARGET_DIR:-}"

if [ -n "$MIRI_TARGET_DIR" ]; then
  case "$MIRI_TARGET_DIR" in
    /*) ;;
    *) MIRI_TARGET_DIR="$PWD/$MIRI_TARGET_DIR" ;;
  esac
fi

cd "$PKG_ROOT"

if ! cargo +"$MIRI_TOOLCHAIN" miri --version >/dev/null 2>&1; then
  cat >&2 <<EOF
error: Miri is not installed for toolchain ${MIRI_TOOLCHAIN}.
Install the pinned nightly toolchain with Miri and rust-src:
  rustup toolchain install ${MIRI_TOOLCHAIN} --profile minimal --component miri,rust-src
EOF
  exit 1
fi

COMMON_FLAGS=(--manifest-path "$PKG_ROOT/Cargo.toml")
if [ -n "$MIRI_TARGET_DIR" ]; then
  COMMON_FLAGS+=(--target-dir "$MIRI_TARGET_DIR")
fi

echo "Running Miri (${MIRI_TOOLCHAIN}) on ABI and zeroizing-buffer modules"

echo "=== [1/3] Miri: tearleads-wasm raw ABI (strict provenance) ==="
MIRIFLAGS="-Zmiri-strict-provenance -Zmiri-symbolic-alignment-check" \
  cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" \
  -p tearleads-wasm --lib raw_wasm_abi

echo "=== [2/3] Miri: tearleads-engine-wasm ABI buffers (strict provenance) ==="
MIRIFLAGS="-Zmiri-strict-provenance -Zmiri-symbolic-alignment-check" \
  cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" \
  -p tearleads-engine-wasm --lib wasm_abi::tests

echo "=== [3/3] Miri: tearleads-native buffer & pure-Rust C ABI ==="
MIRIFLAGS="-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" \
  -p tearleads-native --lib buffer::tests
MIRIFLAGS="-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" \
  -p tearleads-native --lib c_abi_dispatch_rpc
MIRIFLAGS="-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" \
  -p tearleads-native --lib c_abi_aead
MIRIFLAGS="-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" \
  -p tearleads-native --lib c_abi_backup_chunk

echo "Miri checks passed."
