#!/usr/bin/env bash
# Resolve and freshness-check the external reviews summary before metrics builds
# or full-tier deployments.
set -euo pipefail

PRINT_PATH=false
PREFLIGHT=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --print-path) PRINT_PATH=true ;;
    --preflight) PREFLIGHT=true ;;
    *) echo "Usage: $0 [--print-path] [--preflight]" >&2; exit 1 ;;
  esac
  shift
done

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"

resolve_reviews_summary() {
  if [[ -n "${REVIEWS_SUMMARY_PATH:-}" ]]; then
    printf '%s\n' "$REVIEWS_SUMMARY_PATH"
    return 0
  fi
  local candidate
  if [[ -n "${MATRIX_ARTIFACTS_DIR:-}" ]]; then
    candidate="${MATRIX_ARTIFACTS_DIR%/}/reviews/summary.json"
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
    return 1
  fi
  for candidate in \
    "$REPO_ROOT/../matrix-artifacts/reviews/summary.json" \
    "$REPO_ROOT/../../matrix-artifacts/reviews/summary.json" \
    "$REPO_ROOT/../../../matrix-artifacts/reviews/summary.json"; do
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

MAX_AGE_HOURS="${REVIEWS_SUMMARY_MAX_AGE_HOURS:-36}"
if ! [[ "$MAX_AGE_HOURS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: REVIEWS_SUMMARY_MAX_AGE_HOURS must be a positive integer (got '$MAX_AGE_HOURS')." >&2
  exit 1
fi
CHECK_AGE_HOURS="$MAX_AGE_HOURS"
if [[ "$PREFLIGHT" == true && "$MAX_AGE_HOURS" -ge 2 ]]; then
  CHECK_AGE_HOURS=$((MAX_AGE_HOURS - 1))
fi
if ! RAW_SUMMARY="$(resolve_reviews_summary)"; then
  echo "ERROR: Reviews summary not found. Run matrix 'bun run reviews:report' first, set REVIEWS_SUMMARY_PATH, or pass --without-reviews." >&2
  exit 1
fi
if [[ ! -s "$RAW_SUMMARY" ]]; then
  echo "ERROR: Reviews summary is missing or empty: $RAW_SUMMARY (pass --without-reviews to deploy without the Reviews tab)." >&2
  exit 1
fi
SUMMARY_FILE="$(to_abs_path "$RAW_SUMMARY")"
NOW_EPOCH="$(date +%s)"
MTIME_EPOCH="$(file_mtime_epoch "$SUMMARY_FILE")"
AGE_SECONDS=$((NOW_EPOCH - MTIME_EPOCH))
MAX_AGE_SECONDS=$((CHECK_AGE_HOURS * 3600))
if (( AGE_SECONDS > MAX_AGE_SECONDS )); then
  AGE_HOURS=$((AGE_SECONDS / 3600))
  echo "ERROR: Reviews summary '$SUMMARY_FILE' is stale (${AGE_HOURS}h old; max ${CHECK_AGE_HOURS}h). Refresh with matrix 'bun run reviews:report' or pass --without-reviews." >&2
  exit 1
fi
bun "$REPO_ROOT/packages/metrics/scripts/validateReviewsSummary.ts" "$SUMMARY_FILE" "$CHECK_AGE_HOURS"
if [[ "$PRINT_PATH" == true ]]; then
  printf '%s\n' "$SUMMARY_FILE"
fi
