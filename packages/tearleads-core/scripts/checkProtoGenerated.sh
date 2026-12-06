#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$PKG_ROOT"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

buf generate --output "$tmp_dir"

if ! diff -ru "$PKG_ROOT/src/generated" "$tmp_dir/src/generated"; then
  echo "Generated Protobuf TypeScript bindings are out of date. Run: bun run --cwd packages/tearleads-core generate:proto" >&2
  exit 1
fi
