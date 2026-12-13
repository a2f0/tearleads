#!/bin/sh
set -eu

# Builds (incrementally) and executes the native Rust `tearleads` CLI binary
# while preserving the caller's working directory so relative paths work as
# given. Set TEARLEADS_CLI_BIN to skip the Cargo build and run a prebuilt
# binary directly.

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd -P)"

if [ -n "${INIT_CWD:-}" ]; then
  cd -- "$INIT_CWD"
fi

if [ -n "${TEARLEADS_CLI_BIN:-}" ]; then
  exec "$TEARLEADS_CLI_BIN" "$@"
fi

# Show Cargo build progress when tracing or attached to an interactive terminal
# so cold or incremental release-native rebuilds never look hung; keep `--quiet`
# for non-interactive, non-trace invocations so programmatic stderr stays clean.
CARGO_VERBOSE=0
if [ -t 2 ] || [ "${TEARLEADS_TRACE:-}" = "1" ]; then
  CARGO_VERBOSE=1
else
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      --trace)
        CARGO_VERBOSE=1
        break
        ;;
    esac
  done
fi

if [ "$CARGO_VERBOSE" = "1" ]; then
  cargo build --locked --profile release-native \
    --manifest-path "$REPO_ROOT/packages/core/Cargo.toml" \
    -p tearleads-cli
else
  cargo build --quiet --locked --profile release-native \
    --manifest-path "$REPO_ROOT/packages/core/Cargo.toml" \
    -p tearleads-cli
fi

TARGET_DIR="${CARGO_TARGET_DIR:-$REPO_ROOT/packages/core/target}"
if [ -n "${CARGO_BUILD_TARGET:-}" ]; then
  BIN_PATH="$TARGET_DIR/$CARGO_BUILD_TARGET/release-native/tearleads"
else
  BIN_PATH="$TARGET_DIR/release-native/tearleads"
fi

exec "$BIN_PATH" "$@"
