#!/usr/bin/env bash
# Witness domains have independent state and never depend on server outputs.
set -euo pipefail
# Wait for the foreground Terraform to finish, then stop even if it exits zero.
# Do not forward another interrupt: Terraform uses it to abort state recovery.
trap 'exit 130' INT
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=./common.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/common.sh"
# shellcheck source=./tierCloudflareDomainStack.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/tierCloudflareDomainStack.sh"
run_tier_cloudflare_domain_stack "$REPO_ROOT" witness "$@"
