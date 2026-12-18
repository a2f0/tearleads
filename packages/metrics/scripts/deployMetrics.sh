#!/usr/bin/env bash
# Publish the static metrics site, then attach its independently managed domain.
set -euo pipefail

TIER="${1:-}"
case "$TIER" in staging | prod) shift ;; *) echo "Usage: $0 <staging|prod> [--skip-terraform] [--dry-run] [--without-reviews]" >&2; exit 1 ;; esac
SKIP_TERRAFORM=false
WITHOUT_REVIEWS=false
WRANGLER_ARGS=()
TERRAFORM_ARGS=(apply -auto-approve)
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-terraform) SKIP_TERRAFORM=true ;;
    --dry-run) WRANGLER_ARGS=(--dry-run); TERRAFORM_ARGS=(plan) ;;
    --without-reviews) WITHOUT_REVIEWS=true ;;
    *) echo "ERROR: Unsupported metrics deployment argument: $1" >&2; exit 1 ;;
  esac
  shift
done

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/common.sh"

resolve_reviews_summary() {
  if [[ -n "${REVIEWS_SUMMARY_PATH:-}" ]]; then
    printf '%s\n' "$REVIEWS_SUMMARY_PATH"
    return 0
  fi
  local candidate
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

file_mtime_epoch() {
  local target="$1"
  if stat -f %m "$target" >/dev/null 2>&1; then
    stat -f %m "$target"
  else
    stat -c %Y "$target"
  fi
}

if [[ "$WITHOUT_REVIEWS" == true ]]; then
  unset REVIEWS_SUMMARY_PATH REVIEWS_SUMMARY_MAX_AGE_HOURS
else
  MAX_AGE_HOURS="${REVIEWS_SUMMARY_MAX_AGE_HOURS:-36}"
  if ! [[ "$MAX_AGE_HOURS" =~ ^[1-9][0-9]*$ ]]; then
    echo "ERROR: REVIEWS_SUMMARY_MAX_AGE_HOURS must be a positive integer (got '$MAX_AGE_HOURS')." >&2
    exit 1
  fi
  if ! SUMMARY_FILE="$(resolve_reviews_summary)"; then
    echo "ERROR: Reviews summary not found. Run matrix 'bun run reviews:report' first, set REVIEWS_SUMMARY_PATH, or pass --without-reviews." >&2
    exit 1
  fi
  if [[ ! -s "$SUMMARY_FILE" ]]; then
    echo "ERROR: Reviews summary is missing or empty: $SUMMARY_FILE (pass --without-reviews to deploy without the Reviews tab)." >&2
    exit 1
  fi
  NOW_EPOCH="$(date +%s)"
  MTIME_EPOCH="$(file_mtime_epoch "$SUMMARY_FILE")"
  AGE_SECONDS=$((NOW_EPOCH - MTIME_EPOCH))
  MAX_AGE_SECONDS=$((MAX_AGE_HOURS * 3600))
  if (( AGE_SECONDS > MAX_AGE_SECONDS )); then
    AGE_HOURS=$((AGE_SECONDS / 3600))
    echo "ERROR: Reviews summary '$SUMMARY_FILE' is stale (${AGE_HOURS}h old; max ${MAX_AGE_HOURS}h). Refresh with matrix 'bun run reviews:report' or pass --without-reviews." >&2
    exit 1
  fi
  export REVIEWS_SUMMARY_PATH="$SUMMARY_FILE"
  export REVIEWS_SUMMARY_MAX_AGE_HOURS="$MAX_AGE_HOURS"
fi

load_secrets_env "$TIER"
validate_cloudflare_env
validate_domain_env
if [[ "$SKIP_TERRAFORM" == false ]]; then validate_tf_state_env; fi

export CLOUDFLARE_API_TOKEN="${TF_VAR_cloudflare_api_token:?}"
export CLOUDFLARE_ACCOUNT_ID="${TF_VAR_cloudflare_account_id:?}"
export WRANGLER_SEND_METRICS=false
export CI=true
if [[ "$TIER" == staging ]]; then
  export PUBLIC_ENVIRONMENT=staging
else
  export PUBLIC_ENVIRONMENT=production
fi

cd "$REPO_ROOT/packages/metrics"
bun run build
bun run deploy:assets --env "$TIER" "${WRANGLER_ARGS[@]+"${WRANGLER_ARGS[@]}"}"
if [[ "$SKIP_TERRAFORM" == false ]]; then
  "$REPO_ROOT/terraform/scripts/run-metrics-stack.sh" "$TIER" "${TERRAFORM_ARGS[@]}"
fi
echo "Metrics deployment command completed ($TIER)."
