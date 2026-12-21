#!/usr/bin/env bash
# Resolve, freshness-check, and schema-validate an external metrics feed before
# builds or full-tier deployments.
set -euo pipefail

FEED="${1:-}"
if [[ -z "$FEED" ]]; then
  echo "Usage: $0 <reviews|ci|delivery|nightly-probes> [--print-path] [--optional-missing]" >&2
  exit 1
fi
shift

PRINT_PATH=false
OPTIONAL_MISSING=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --print-path) PRINT_PATH=true ;;
    --optional-missing) OPTIONAL_MISSING=true ;;
    *) echo "Usage: $0 <reviews|ci|delivery|nightly-probes> [--print-path] [--optional-missing]" >&2; exit 1 ;;
  esac
  shift
done

case "$FEED" in
  reviews)
    LABEL="Reviews summary"
    ENV_PATH_NAME="REVIEWS_SUMMARY_PATH"
    ENV_MAX_AGE_NAME="REVIEWS_SUMMARY_MAX_AGE_HOURS"
    REL_PATH="reviews/summary.json"
    WITHOUT_FLAG="--without-reviews"
    REFRESH_HINT="matrix 'bun run reviews:report'"
    ;;
  ci)
    LABEL="CI timings summary"
    ENV_PATH_NAME="CI_TIMINGS_PATH"
    ENV_MAX_AGE_NAME="CI_TIMINGS_MAX_AGE_HOURS"
    REL_PATH="tearleads/ci-timings.json"
    WITHOUT_FLAG="--without-ci"
    REFRESH_HINT="matrix 'bun run ci:report'"
    ;;
  delivery)
    LABEL="Delivery summary"
    ENV_PATH_NAME="DELIVERY_SUMMARY_PATH"
    ENV_MAX_AGE_NAME="DELIVERY_SUMMARY_MAX_AGE_HOURS"
    REL_PATH="tearleads/delivery.json"
    WITHOUT_FLAG="--without-delivery"
    REFRESH_HINT="matrix 'bun run delivery:report'"
    ;;
  nightly-probes)
    LABEL="Nightly probes summary"
    ENV_PATH_NAME="NIGHTLY_PROBES_PATH"
    ENV_MAX_AGE_NAME="NIGHTLY_PROBES_MAX_AGE_HOURS"
    REL_PATH="tearleads/nightly-probes.json"
    WITHOUT_FLAG="--without-nightly-probes"
    REFRESH_HINT="'bun run metrics:nightly-probes'"
    ;;
  *)
    echo "ERROR: Unsupported external feed '$FEED'." >&2
    exit 1
    ;;
esac

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"

ENV_PATH_VALUE="${!ENV_PATH_NAME:-}"
EXPLICIT_ENV=false
if [[ -n "$ENV_PATH_VALUE" ]]; then
  EXPLICIT_ENV=true
fi

resolve_external_feed() {
  if [[ "$EXPLICIT_ENV" == true ]]; then
    printf '%s\n' "$ENV_PATH_VALUE"
    return 0
  fi
  local candidate
  if [[ -n "${MATRIX_ARTIFACTS_DIR:-}" ]]; then
    candidate="${MATRIX_ARTIFACTS_DIR%/}/${REL_PATH}"
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
    return 1
  fi
  for candidate in \
    "$REPO_ROOT/../matrix-artifacts/${REL_PATH}" \
    "$REPO_ROOT/../../matrix-artifacts/${REL_PATH}" \
    "$REPO_ROOT/../../../matrix-artifacts/${REL_PATH}"; do
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

to_abs_path() {
  local target="$1"
  local dir base
  dir="$(CDPATH='' cd -P -- "$(dirname -- "$target")" && pwd -P)"
  base="$(basename -- "$target")"
  printf '%s/%s\n' "$dir" "$base"
}

file_mtime_epoch() {
  local target="$1"
  if stat -f %m "$target" >/dev/null 2>&1; then
    stat -f %m "$target"
  else
    stat -c %Y "$target"
  fi
}

MAX_AGE_HOURS="${!ENV_MAX_AGE_NAME:-36}"
if ! [[ "$MAX_AGE_HOURS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: ${ENV_MAX_AGE_NAME} must be a positive integer (got '$MAX_AGE_HOURS')." >&2
  exit 1
fi
if ! RAW_FEED="$(resolve_external_feed)"; then
  if [[ "$OPTIONAL_MISSING" == true && "$EXPLICIT_ENV" == false ]]; then
    exit 0
  fi
  echo "ERROR: ${LABEL} not found. Run ${REFRESH_HINT} first, set ${ENV_PATH_NAME}, or pass ${WITHOUT_FLAG}." >&2
  exit 1
fi
if [[ ! -s "$RAW_FEED" ]]; then
  echo "ERROR: ${LABEL} is missing or empty: $RAW_FEED (pass ${WITHOUT_FLAG} to deploy without this feed)." >&2
  exit 1
fi
FEED_FILE="$(to_abs_path "$RAW_FEED")"
NOW_EPOCH="$(date +%s)"
MTIME_EPOCH="$(file_mtime_epoch "$FEED_FILE")"
AGE_SECONDS=$((NOW_EPOCH - MTIME_EPOCH))
MAX_AGE_SECONDS=$((MAX_AGE_HOURS * 3600))
if (( AGE_SECONDS > MAX_AGE_SECONDS )); then
  AGE_HOURS=$((AGE_SECONDS / 3600))
  echo "ERROR: ${LABEL} '$FEED_FILE' is stale (${AGE_HOURS}h old; max ${MAX_AGE_HOURS}h). Refresh with ${REFRESH_HINT} or pass ${WITHOUT_FLAG}." >&2
  exit 1
fi
bun "$REPO_ROOT/packages/metrics/scripts/validateExternalFeed.ts" "$FEED" "$FEED_FILE" "$MAX_AGE_HOURS"
if [[ "$PRINT_PATH" == true ]]; then
  printf '%s\n' "$FEED_FILE"
fi
