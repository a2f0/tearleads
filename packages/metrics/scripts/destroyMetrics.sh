#!/usr/bin/env bash
# Remove a tier's metrics domain before deleting its static assets Worker.
set -euo pipefail
if [[ $# -ne 1 ]]; then
  echo "Usage: $(basename "$0") <staging|prod>" >&2
  exit 1
fi
TIER="$1"
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
# shellcheck source=../../../terraform/scripts/teardownGuard.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/teardownGuard.sh"
require_teardown_authorized "$TIER"
# shellcheck source=../../../terraform/scripts/workerTeardown.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/workerTeardown.sh"
# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/common.sh"
load_secrets_env "$TIER"
validate_cloudflare_env
export CLOUDFLARE_API_TOKEN="${TF_VAR_cloudflare_api_token:?}"
export CLOUDFLARE_ACCOUNT_ID="${TF_VAR_cloudflare_account_id:?}"
export WRANGLER_SEND_METRICS=false
"$REPO_ROOT/terraform/scripts/destroy-stack.sh" "$TIER" metrics
cd "$REPO_ROOT/packages/metrics"
delete_worker bun run destroy:assets --env "$TIER" --force
