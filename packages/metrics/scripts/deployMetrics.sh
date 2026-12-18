#!/usr/bin/env bash
# Publish the static metrics site, then attach its independently managed domain.
set -euo pipefail

TIER="${1:-}"
case "$TIER" in staging | prod) shift ;; *) echo "Usage: $0 <staging|prod> [--skip-terraform] [--dry-run] [--without-reviews]" >&2; exit 1 ;; esac
SKIP_TERRAFORM=false
WITHOUT_REVIEWS=false
VERIFIED_SUMMARY=""
WRANGLER_ARGS=()
TERRAFORM_ARGS=(apply -auto-approve)
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-terraform) SKIP_TERRAFORM=true ;;
    --dry-run) WRANGLER_ARGS=(--dry-run); TERRAFORM_ARGS=(plan) ;;
    --without-reviews) WITHOUT_REVIEWS=true ;;
    --verified-reviews-summary)
      shift
      [[ $# -gt 0 && -n "$1" ]] || { echo "ERROR: --verified-reviews-summary requires a path." >&2; exit 1; }
      VERIFIED_SUMMARY="$1"
      ;;
    *) echo "ERROR: Unsupported metrics deployment argument: $1" >&2; exit 1 ;;
  esac
  shift
done

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/common.sh"

if [[ "$WITHOUT_REVIEWS" == true ]]; then
  unset REVIEWS_SUMMARY_PATH REVIEWS_SUMMARY_MAX_AGE_HOURS
elif [[ -n "$VERIFIED_SUMMARY" ]]; then
  if [[ ! -s "$VERIFIED_SUMMARY" ]]; then
    echo "ERROR: Preflighted reviews summary is missing or empty: $VERIFIED_SUMMARY" >&2
    exit 1
  fi
  VERIFIED_SUMMARY="$(CDPATH='' cd -P -- "$(dirname -- "$VERIFIED_SUMMARY")" && pwd -P)/$(basename -- "$VERIFIED_SUMMARY")"
  bun "$REPO_ROOT/packages/metrics/scripts/validateReviewsSummary.ts" "$VERIFIED_SUMMARY"
  export REVIEWS_SUMMARY_PATH="$VERIFIED_SUMMARY"
  unset REVIEWS_SUMMARY_MAX_AGE_HOURS
else
  MAX_AGE_HOURS="${REVIEWS_SUMMARY_MAX_AGE_HOURS:-36}"
  SUMMARY_FILE="$("$REPO_ROOT/packages/metrics/scripts/checkReviewsSummary.sh" --print-path)"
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
