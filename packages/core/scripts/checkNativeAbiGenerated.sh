#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

bun "$PKG_ROOT/scripts/generateNativeAbi.ts" \
  --output "$tmp_dir/generatedNativeAbi.ts" \
  --c-header "$tmp_dir/tearleads_native.h"

if ! diff -u "$PKG_ROOT/src/generatedNativeAbi.ts" "$tmp_dir/generatedNativeAbi.ts"; then
  echo "Generated native C ABI TypeScript bindings are out of date. Run: bun run --cwd packages/core generate:native-abi" >&2
  exit 1
fi

if ! diff -u "$PKG_ROOT/include/tearleads_native.h" "$tmp_dir/tearleads_native.h"; then
  echo "Generated native C ABI header is out of date. Run: bun run --cwd packages/core generate:native-abi" >&2
  exit 1
fi
