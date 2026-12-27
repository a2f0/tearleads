#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"

KANI_VERSION="${KANI_VERSION:-0.68.0}"
KANI_HARNESS_TIMEOUT="${KANI_HARNESS_TIMEOUT:-240s}"

if ! command -v cargo-kani >/dev/null 2>&1; then
  cat >&2 <<EOF
error: cargo-kani is not installed on PATH.
Install the pinned Kani verifier (${KANI_VERSION}) and toolchain bundle with:
  cargo install --locked --version ${KANI_VERSION} kani-verifier
  cargo kani setup
EOF
  exit 1
fi

# On macOS, CBMC's `goto-instrument --add-library` invokes clang against
# `<string.h>` and fails unless SDKROOT points at the active macOS SDK.
if [ "$(uname -s)" = "Darwin" ] && [ -z "${SDKROOT:-}" ] && command -v xcrun >/dev/null 2>&1; then
  SDKROOT="$(xcrun --show-sdk-path)"
  export SDKROOT
fi

installed_version="$(cargo-kani --version | awk 'NR == 1 { print }')"
if [ "${KANI_ALLOW_VERSION_MISMATCH:-0}" != "1" ]; then
  case "$installed_version" in
    *"${KANI_VERSION}"*) ;;
    *)
      cat >&2 <<EOF
error: installed Kani verifier (${installed_version}) does not match pinned ${KANI_VERSION}.
Install the pinned version with:
  cargo install --locked --version ${KANI_VERSION} kani-verifier
  cargo kani setup
Or bypass this check locally with KANI_ALLOW_VERSION_MISMATCH=1.
EOF
      exit 1
      ;;
  esac
fi
echo "Running Kani proofs (${installed_version}, pinned ${KANI_VERSION}, timeout ${KANI_HARNESS_TIMEOUT})"

# Use sha2's portable pure-Rust backend when compiling Kani harnesses so
# x86_64/aarch64 SIMD intrinsics and cpufeatures inline assembly are absent
# from reachable transparency verifier call graphs.
sha2_soft_cfg="$(printf -- '--cfg sha2_backend=%ssoft%s' '"' '"')"
export RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }${sha2_soft_cfg}"

exec cargo kani \
  --manifest-path "$PKG_ROOT/Cargo.toml" \
  -p tearleads-fuzz \
  -j \
  -Z unstable-options \
  --harness-timeout "$KANI_HARNESS_TIMEOUT" \
  --output-format terse \
  "$@"
