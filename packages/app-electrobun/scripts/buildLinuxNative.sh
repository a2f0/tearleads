#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || "$(uname -sm)" != "Linux x86_64" ]]; then
  echo "Usage: $0 <staging|production> (requires Linux x64)" >&2
  exit 1
fi
export ELECTROBUN_RELEASE_TIER="$1"
# This container holds no upload token and no Git checkout. The Sentry wrapper
# still stages and checks source maps outside the app, leaving them for
# releaseLinux.sh to copy out and upload from the host before publishing. The
# wrapper honours this only in a source archive and requires BUILD_GIT_SHA.
export TEARLEADS_ELECTROBUN_SOURCEMAP_UPLOAD=deferred
case "$1" in
  staging)
    CHANNEL=canary
    export BUN_PUBLIC_API_BASE_URL=https://api-staging.tearleads.com
    export BUN_PUBLIC_WS_URL=wss://api-staging.tearleads.com/events
    ;;
  production)
    CHANNEL=stable
    export BUN_PUBLIC_API_BASE_URL=https://api.tearleads.com
    export BUN_PUBLIC_WS_URL=wss://api.tearleads.com/events
    ;;
  *) echo "Unknown release tier: $1" >&2; exit 1 ;;
esac
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$REPO_ROOT"
bun --no-env-file --config=/dev/null packages/core/scripts/validateTransparencyManifestEnv.ts "$1"
bunx turbo run build --filter='app-electrobun^...'
sh scripts/lib/buildBrandImages.sh electrobun
# GNU tar's default format emits LongLink records for long PDF font paths.
# Electrobun's Linux installer accepts ustar paths but rejects LongLink records.
TAR_OPTIONS=--format=ustar sh packages/app-electrobun/scripts/buildElectrobun.sh --env="$CHANNEL"
bun packages/app-electrobun/scripts/verifyLinuxArtifacts.ts "$1"
