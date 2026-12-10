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
echo "Running Kani proofs (${installed_version}, pinned ${KANI_VERSION}, timeout ${KANI_HARNESS_TIMEOUT})"

# Disable assertion-reachability sub-queries (`--no-assertion-reach-checks`):
# every safety, bounds, overflow, and `kani::assert` check still executes in
# full under CBMC, while avoiding O(checks) redundant SAT invocations on 64-bit
# Gregorian division harnesses.
exec cargo kani \
  --manifest-path "$PKG_ROOT/Cargo.toml" \
  -p tearleads-fuzz \
  -j \
  --no-assertion-reach-checks \
  -Z unstable-options \
  --harness-timeout "$KANI_HARNESS_TIMEOUT" \
  --output-format terse \
  "$@"
