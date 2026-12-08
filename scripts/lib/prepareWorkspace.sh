#!/usr/bin/env sh
# Bring a checkout's dependencies and its @tearleads/core WASM bundle up to date
# before a local release builds from it. A pull can add a workspace dependency
# that only an install links, or change the Rust sources behind the gitignored
# packages/core/pkg bundle that every host loads; without both, the build cannot
# resolve the package or ships a stale runtime.
#
# The install is the frozen, retried one CI runs. Turbo keys the core build on
# its sources, so a checkout already prepared repeats neither step's work.
set -eu

CDPATH='' cd -P -- "$(dirname -- "$0")/../.."

sh scripts/lib/installDependencies.sh
bunx --no-install turbo run build --filter=@tearleads/core
