#!/usr/bin/env bash
# Build and ship every Tearleads release artifact.
#
# Runs in order:
#   1. iOS release upload to TestFlight (scripts/release/uploadIosRelease.sh)
#   2. Android release upload to Google Play (scripts/release/uploadAndroidRelease.sh)
#   3. Staging deploy, application artifacts only (--skip-terraform)
#   4. Production deploy, application artifacts only (--skip-terraform)
#
# The iOS steps isolate Match signing assets in random-password keychains that
# are deleted after each archive, so they do not need the login keychain password.
#
# On success it prints the TestFlight build number and Google Play version code
# the two upload steps reported, followed by a per-step timing summary.

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd -P)"
# shellcheck source=packages/metrics/scripts/externalFeeds.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/packages/metrics/scripts/externalFeeds.sh"
metrics_feeds_init

usage() {
  cat <<EOF
Usage: $(basename "$0") [--without-reviews] [--without-ci] [--without-delivery] [--without-nightly-probes]

Runs, in order:
  1. scripts/release/uploadIosRelease.sh
  2. scripts/release/uploadAndroidRelease.sh
  3. scripts/deploy/deployStaging.sh --skip-terraform
  4. scripts/deploy/deployProduction.sh --skip-terraform

Reports the iOS build number and Android version code from steps 1-2, plus a
per-step timing summary, once every step succeeds.

Options:
  --without-reviews         Deploy metrics without the optional external agent-reviews summary.
  --without-ci              Deploy metrics without the optional external CI timings summary.
  --without-delivery        Deploy metrics without the optional external delivery summary.
  --without-nightly-probes  Deploy metrics without the optional external nightly-probes summary.
  -h, --help                Show this help and exit.
EOF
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

metrics_feeds_preflight "$REPO_ROOT"

BUILD_NUMBERS=()
CAPTURE_FILES=()

trap 'rm -f "${CAPTURE_FILES[@]+"${CAPTURE_FILES[@]}"}"' EXIT

# shellcheck source=scripts/lib/stepTimings.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/../lib/stepTimings.sh"
step_timings_reset

# Same as step_timings_run, but also records the build number the upload script
# reports.
#
# Scraping stdout is the only channel available: both upload scripts mktemp
# their own IOS_/ANDROID_RELEASE_BUILD_NUMBER_FILE, export it over anything we
# set, and delete it on exit, so the Fastlane-resolved number is only readable
# from the "Build number: <n>" line they echo when the upload finishes. tee
# keeps that output streaming to the terminal meanwhile; the keychain password
# prompts are written to stderr, so they stay unbuffered and visible.
run_upload_step() {
  local label="$1"
  shift
  step_timings_begin "$label" "$@"
  local capture
  capture="$(mktemp "${TMPDIR:-/tmp}/uploadAllReleases-$label.XXXXXX")"
  CAPTURE_FILES+=("$capture")
  # pipefail (set above) makes a failing upload fail the pipeline, not tee.
  "$@" | tee "$capture"
  local reported
  reported="$(sed -n 's/^Build number: //p' "$capture" | tail -n 1)"
  BUILD_NUMBERS+=("$(printf '%-12s %s' "$label" "${reported:-not reported}")")
  step_timings_end
}

print_build_number_summary() {
  echo "--- Build numbers ---"
  local row
  for row in "${BUILD_NUMBERS[@]+"${BUILD_NUMBERS[@]}"}"; do
    echo "  $row"
  done
  echo ""
}

echo "=== Tearleads Full Release ==="
echo ""

metrics_feeds_build_args
DEPLOY_ARGS=(--skip-terraform "${METRICS_FEED_ARGS[@]+"${METRICS_FEED_ARGS[@]}"}")

# Staging store uploads are intentionally separate:
# uploadIosStagingRelease.sh and uploadAndroidStagingRelease.sh.
run_upload_step "ios" "$SCRIPT_DIR/uploadIosRelease.sh"
run_upload_step "android" "$SCRIPT_DIR/uploadAndroidRelease.sh"
step_timings_run "staging" "$SCRIPT_DIR/../deploy/deployStaging.sh" "${DEPLOY_ARGS[@]}"
step_timings_run "production" "$SCRIPT_DIR/../deploy/deployProduction.sh" "${DEPLOY_ARGS[@]}"

echo "=== Release finished ==="
echo "All steps succeeded."
echo ""
print_build_number_summary
step_timings_summary
