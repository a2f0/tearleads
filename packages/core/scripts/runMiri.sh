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

MIRI_LOG="$(mktemp "${TMPDIR:-/tmp}/tearleads-miri-log.XXXXXX")"
trap 'rm -f "$MIRI_LOG"' EXIT

run_miri_test() {
  local miri_flags="$1"
  shift
  local status
  set +e
  MIRIFLAGS="$miri_flags" cargo +"$MIRI_TOOLCHAIN" miri test "${COMMON_FLAGS[@]}" "$@" 2>&1 | tee "$MIRI_LOG"
  status="${PIPESTATUS[0]}"
  set -e
  if [ "$status" -ne 0 ]; then
    return "$status"
  fi
  if ! grep -Eq 'test result: ok\. [1-9][0-9]* passed;' "$MIRI_LOG"; then
    echo "error: Miri filter matched zero passing tests: $*" >&2
    return 1
  fi
}

echo "Running Miri (${MIRI_TOOLCHAIN}) on ABI and zeroizing-buffer modules"

echo "=== [1/3] Miri: tearleads-wasm raw ABI (strict provenance) ==="
run_miri_test "-Zmiri-strict-provenance -Zmiri-symbolic-alignment-check" \
  -p tearleads-wasm --lib raw_wasm_abi

echo "=== [2/3] Miri: tearleads-engine-wasm ABI buffers (strict provenance) ==="
run_miri_test "-Zmiri-strict-provenance -Zmiri-symbolic-alignment-check" \
  -p tearleads-engine-wasm --lib wasm_abi::tests

echo "=== [3/3] Miri: tearleads-native buffer & pure-Rust C ABI ==="
run_miri_test "-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  -p tearleads-native --lib buffer::tests
run_miri_test "-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  -p tearleads-native --lib c_abi_dispatch_rpc
run_miri_test "-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  -p tearleads-native --lib c_abi_aead
run_miri_test "-Zmiri-permissive-provenance -Zmiri-symbolic-alignment-check" \
  -p tearleads-native --lib c_abi_backup_chunk

echo "Miri checks passed."
