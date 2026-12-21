#!/usr/bin/env bash
# Deploy every staging target, publish its native releases, then promote the
# same release to production.
#
# Runs in order:
#   1. Staging infrastructure, Workers, and native releases
#   2. Production infrastructure, Workers, and native releases

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd -P)"
# shellcheck source=packages/metrics/scripts/externalFeeds.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/packages/metrics/scripts/externalFeeds.sh"
metrics_feeds_init

usage() {
  cat <<USAGE
Usage: $(basename "$0") [--without-reviews] [--without-ci] [--without-delivery] [--without-nightly-probes]

Deploys and publishes every staging target before promoting the same release
to production. Terraform, Workers, and both native stores are included.

Options:
  --without-reviews         Deploy metrics without the optional external agent-reviews summary.
  --without-ci              Deploy metrics without the optional external CI timings summary.
  --without-delivery        Deploy metrics without the optional external delivery summary.
  --without-nightly-probes  Deploy metrics without the optional external nightly-probes summary.
  -h, --help                Show this help and exit.
USAGE
}

while [[ $# -gt 0 ]]; do
  if metrics_feeds_try_arg false "$@"; then
    shift "$METRICS_FEED_SHIFT"
    continue
  fi
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

cd "$REPO_ROOT"

metrics_feeds_preflight "$REPO_ROOT"

# shellcheck source=scripts/lib/stepTimings.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/stepTimings.sh"
step_timings_reset

echo "=== Tearleads Everything Deployment ==="
echo ""

metrics_feeds_build_args
TIER_ARGS=("${METRICS_FEED_ARGS[@]+"${METRICS_FEED_ARGS[@]}"}")

step_timings_run "deploy-staging" "$SCRIPT_DIR/deployStaging.sh" "${TIER_ARGS[@]+"${TIER_ARGS[@]}"}"
step_timings_run "ios-staging" "$SCRIPT_DIR/../release/uploadIosStagingRelease.sh"
step_timings_run "android-staging" "$SCRIPT_DIR/../release/uploadAndroidStagingRelease.sh"

step_timings_run "deploy-production" "$SCRIPT_DIR/deployProduction.sh" "${TIER_ARGS[@]+"${TIER_ARGS[@]}"}"
step_timings_run "ios-production" "$SCRIPT_DIR/../release/uploadIosRelease.sh"
step_timings_run "android-production" "$SCRIPT_DIR/../release/uploadAndroidRelease.sh"

echo "=== Everything deployment finished ==="
echo "All steps succeeded."
echo ""
step_timings_summary
