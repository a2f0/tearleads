#!/usr/bin/env bash
# Keep staging and production infrastructure behavior identical. Environment
# names, backend keys, and staging's missing destroy guards are the only
# expected textual differences.

set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
STACKS="$REPO_ROOT/terraform/stacks"

normalize_tier_names() {
  sed \
    -e 's/Staging/Environment/g' \
    -e 's/Production/Environment/g' \
    -e 's/staging/environment/g' \
    -e 's/production/environment/g' \
    -e 's/prod/environment/g' \
    "$1"
}

# Staging stacks are disposable, so they omit the production destroy guards.
# Dropping the guard lines leaves uneven blank lines behind; squeeze them.
normalize_destroy_guards() {
  grep -v -E '^[[:space:]]*(lifecycle \{|prevent_destroy[[:space:]]*=.*|\})[[:space:]]*$' | cat -s
}

compare_tier_files() {
  local staging_file="$1"
  local prod_file="$2"
  local filter="${3:-cat}"

  if ! diff -u \
    --label "${staging_file#"$REPO_ROOT"/}" \
    --label "${prod_file#"$REPO_ROOT"/}" \
    <(normalize_tier_names "$staging_file" | "$filter") \
    <(normalize_tier_names "$prod_file" | "$filter"); then
    echo "ERROR: Staging and production infrastructure have drifted." >&2
    return 1
  fi
}

compare_stack() {
  local stack="$1"
  local filter="${2:-cat}"
  local staging_file
  for staging_file in "$STACKS/staging/$stack"/*.tf; do
    compare_tier_files "$staging_file" "$STACKS/prod/$stack/$(basename "$staging_file")" "$filter"
  done
  for prod_file in "$STACKS/prod/$stack"/*.tf; do
    if [[ ! -f "$STACKS/staging/$stack/$(basename "$prod_file")" ]]; then
      echo "ERROR: ${prod_file#"$REPO_ROOT"/} has no staging counterpart." >&2
      return 1
    fi
  done
}

# The Terraform interpolations below are literal text to find, not expansions.
# shellcheck disable=SC2016
assert_worker_names() {
  local tier="$1"
  local edge="$STACKS/$tier/edge/main.tf"
  local api_config="$REPO_ROOT/packages/api/wrangler.jsonc"
  local variant
  grep -Fq 'worker_name           = "tearleads-platform-api-${var.deployment_tier}"' "$edge" ||
    { echo "ERROR: $tier edge stack must attach the API hostname to the platform API Worker." >&2; return 1; }
  grep -Fq "\"name\": \"tearleads-platform-api-$tier\"" "$api_config" ||
    { echo "ERROR: packages/api/wrangler.jsonc must name the $tier Worker tearleads-platform-api-$tier." >&2; return 1; }
  for variant in app demo; do
    grep -Fq "worker_name           = \"tearleads-$variant-\${var.deployment_tier}\"" "$edge" ||
      { echo "ERROR: $tier edge stack must attach the $variant hostname to its asset Worker." >&2; return 1; }
    grep -Fq "\"name\": \"tearleads-$variant-$tier\"" "$REPO_ROOT/packages/app-web/wrangler.$variant.jsonc" ||
      { echo "ERROR: packages/app-web/wrangler.$variant.jsonc must name the $tier Worker tearleads-$variant-$tier." >&2; return 1; }
  done
  grep -Fq 'worker_name           = "tearleads-metrics-${var.deployment_tier}"' "$STACKS/$tier/metrics/main.tf" ||
    { echo "ERROR: $tier metrics stack must attach the metrics hostname to its asset Worker." >&2; return 1; }
  grep -Fq "\"name\": \"tearleads-metrics-$tier\"" "$REPO_ROOT/packages/metrics/wrangler.jsonc" ||
    { echo "ERROR: packages/metrics/wrangler.jsonc must name the $tier Worker tearleads-metrics-$tier." >&2; return 1; }
  grep -Fq 'worker_name           = "tearleads-witness-${var.deployment_tier}"' "$STACKS/$tier/witness/main.tf" ||
    { echo "ERROR: $tier witness stack must attach the witness hostname to its witness Worker." >&2; return 1; }
  grep -Fq "\"name\": \"tearleads-witness-$tier\"" "$REPO_ROOT/packages/witness/wrangler.jsonc" ||
    { echo "ERROR: packages/witness/wrangler.jsonc must name the $tier Worker tearleads-witness-$tier." >&2; return 1; }
}

assert_api_deploy_ordering() {
  local deploy_file="$REPO_ROOT/packages/api/scripts/deployApi.sh"
  local build_line migration_line secrets_line publish_line

  build_line="$(awk 'index($0, "build_api_worker ") { print NR; exit }' "$deploy_file")"
  migration_line="$(awk 'index($0, "bun src/index.ts migrate") { print NR; exit }' "$deploy_file")"
  secrets_line="$(awk 'index($0, "wrangler secret bulk") { print NR; exit }' "$deploy_file")"
  publish_line="$(awk 'index($0, "wrangler deploy ") && index($0, "--no-bundle") { print NR; exit }' "$deploy_file")"
  if [ -z "$build_line" ] || [ -z "$migration_line" ] || [ -z "$secrets_line" ] || [ -z "$publish_line" ] ||
    [ "$build_line" -ge "$migration_line" ] || [ "$migration_line" -ge "$secrets_line" ] || [ "$secrets_line" -ge "$publish_line" ]; then
    echo "ERROR: API deploy must build/upload maps, migrate, sync secrets, then publish without rebuilding: $deploy_file" >&2
    return 1
  fi
}

assert_tier_deploy_ordering() {
  local deploy_file="$1"
  local previous=0
  local step line
  for step in prepareWorkspace.sh prepare-storage.sh prepare-postgres.sh Witness.sh deployApi.sh AppWeb.sh run-edge-stack.sh verifyApi.sh Website.sh Metrics.sh; do
    line="$(awk -v needle="$step" 'index($0, needle) && index($0, "step_timings_run") { print NR; exit }' "$deploy_file")"
    if [ -z "$line" ] || [ "$line" -le "$previous" ]; then
      echo "ERROR: Tier deploy must prepare the workspace, then run storage, database, witness, API, app-web, edge, verification, website, then metrics: $deploy_file" >&2
      return 1
    fi
    previous="$line"
  done
}

assert_tier_deploy_delegation() {
  local deploy_file="$1"
  local tier="$2"
  grep -Fq "exec \"\${REPO_ROOT}/scripts/deploy/deployTier.sh\" $tier \"\$@\"" "$deploy_file" ||
    { echo "ERROR: $deploy_file must delegate to scripts/deploy/deployTier.sh $tier." >&2; return 1; }
}

compare_stack edge
compare_stack metrics
compare_stack witness
compare_stack postgres normalize_destroy_guards
compare_tier_files "$REPO_ROOT/scripts/deploy/deployStaging.sh" "$REPO_ROOT/scripts/deploy/deployProduction.sh"
compare_tier_files "$REPO_ROOT/scripts/deploy/deployStagingWitness.sh" "$REPO_ROOT/scripts/deploy/deployProductionWitness.sh"
assert_worker_names staging
assert_worker_names prod
assert_api_deploy_ordering
assert_tier_deploy_delegation "$REPO_ROOT/scripts/deploy/deployStaging.sh" staging
assert_tier_deploy_delegation "$REPO_ROOT/scripts/deploy/deployProduction.sh" prod
assert_tier_deploy_ordering "$REPO_ROOT/scripts/deploy/deployTier.sh"

echo "Infrastructure parity checks passed."
