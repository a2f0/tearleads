#!/usr/bin/env bash
# Private review-ledger R2 bucket and least-privilege tokens have independent prod state.
set -euo pipefail
trap 'exit 130' INT

ACTION="${1:-}"
case "$ACTION" in
  init | plan | apply | output) shift ;;
  *)
    echo "Usage: $(basename "$0") <init|plan|apply|output> [terraform arguments...]" >&2
    echo "Direct production destroy is disabled for the private reviews bucket." >&2
    exit 1
    ;;
esac

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=terraform/scripts/common.sh
source "$REPO_ROOT/terraform/scripts/common.sh"
run_prod_cloudflare_stack "$REPO_ROOT/terraform/stacks/prod/reviews" "$ACTION" "$@"
