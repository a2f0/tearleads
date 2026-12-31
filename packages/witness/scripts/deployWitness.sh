#!/usr/bin/env bash
# Publish the tier's Cloudflare C2SP transparency witness Worker and attach its
# independently managed custom domain (witness[-staging].<domain>).
#
# Witness signing seeds and allowed log keys live in `.secrets/<tier>/witness.env`
# (kept separate from `.secrets/<tier>/worker.env` so the API deploy never loads
# witness signing seeds, and so retiring the self-hosted witness when cutting
# over to external C2SP witnesses removes only witness.env).
set -euo pipefail

TIER="${1:-}"
case "$TIER" in
  staging | prod) shift ;;
  *)
    echo "Usage: $0 <staging|prod> [--skip-terraform] [--dry-run]" >&2
    exit 1
    ;;
esac

SKIP_TERRAFORM=false
DRY_RUN=false
TERRAFORM_ARGS=(apply -auto-approve)
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-terraform) SKIP_TERRAFORM=true ;;
    --dry-run)
      DRY_RUN=true
      TERRAFORM_ARGS=(plan)
      ;;
    *)
      echo "ERROR: Unsupported witness deployment argument: $1" >&2
      exit 1
      ;;
  esac
  shift
done

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
WITNESS_DIR="$REPO_ROOT/packages/witness"

# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/terraform/scripts/common.sh"
# shellcheck source=../../../scripts/lib/verifyHostname.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/scripts/lib/verifyHostname.sh"

XTRACE_WAS_ENABLED=0
if [[ "$-" == *x* ]]; then
  XTRACE_WAS_ENABLED=1
  set +x
fi

load_secrets_env "$TIER"
_source_optional_env_file "$REPO_ROOT/.secrets/$TIER/witness.env"
export_wrangler_env
validate_domain_env
if [[ "$SKIP_TERRAFORM" == false ]]; then
  validate_tf_state_env
fi

if [[ -z "${WITNESS_SLOTS_JSON:-}" || -z "${WITNESS_ALLOWED_LOGS_JSON:-}" ]]; then
  echo "ERROR: WITNESS_SLOTS_JSON and WITNESS_ALLOWED_LOGS_JSON must be set in .secrets/$TIER/witness.env." >&2
  echo "Generate starter values with: bun packages/witness/scripts/generateWitnessEnv.ts --tier $TIER --domain ${TF_VAR_domain:?}" >&2
  exit 1
fi

(
  cd "$WITNESS_DIR"
  WITNESS_SLOTS_JSON="$WITNESS_SLOTS_JSON" \
    WITNESS_ALLOWED_LOGS_JSON="$WITNESS_ALLOWED_LOGS_JSON" \
    TRANSPARENCY_ACTIVE_LOG_ID="${TRANSPARENCY_ACTIVE_LOG_ID:-}" \
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}" \
    TRANSPARENCY_WITNESS_CONFIG_JSON="${TRANSPARENCY_WITNESS_CONFIG_JSON:-}" \
    bun scripts/validateWitnessEnv.ts
)

if [[ "$DRY_RUN" == true ]]; then
  if [[ "$XTRACE_WAS_ENABLED" -eq 1 ]]; then set -x; fi
  (cd "$WITNESS_DIR" && bunx --no-install wrangler deploy --env "$TIER" --dry-run)
  if [[ "$SKIP_TERRAFORM" == false ]]; then
    "$REPO_ROOT/terraform/scripts/run-witness-stack.sh" "$TIER" "${TERRAFORM_ARGS[@]}"
  fi
  echo "Witness dry-run completed ($TIER)."
  exit 0
fi

umask 077
SECRETS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tearleads-${TIER}-witness-XXXXXX")"
trap 'rm -rf "$SECRETS_DIR"' EXIT
SECRETS_FILE="$SECRETS_DIR/secrets.json"
export WITNESS_SLOTS_JSON
export WITNESS_ALLOWED_LOGS_JSON
jq -n '
  {
    WITNESS_SLOTS_JSON: env.WITNESS_SLOTS_JSON,
    WITNESS_ALLOWED_LOGS_JSON: env.WITNESS_ALLOWED_LOGS_JSON
  }
' >"$SECRETS_FILE"
if ! jq -e 'type == "object" and (to_entries | all(.value | type == "string"))' "$SECRETS_FILE" >/dev/null; then
  echo "ERROR: The witness Worker secrets file is not a flat object of strings." >&2
  exit 1
fi

WORKER_EXISTS=false
SECRET_LIST_STATUS=0
SECRET_LIST_OUTPUT="$(cd "$WITNESS_DIR" && bunx --no-install wrangler secret list --env "$TIER" --format json 2>&1)" || SECRET_LIST_STATUS=$?
SECRET_LIST_PLAIN="$(printf '%s\n' "$SECRET_LIST_OUTPUT" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')"
if [[ "$SECRET_LIST_STATUS" -eq 0 ]]; then
  WORKER_EXISTS=true
elif grep -Eq "code: (10007|10090)\]|Worker \"tearleads-witness-${TIER}\" \(env: ${TIER}\) not found\." <<<"$SECRET_LIST_PLAIN"; then
  WORKER_EXISTS=false
else
  printf '%s\n' "$SECRET_LIST_OUTPUT" >&2
  echo "ERROR: Could not query existing $TIER witness Worker secrets; refusing to guess first-publish ordering." >&2
  exit "$SECRET_LIST_STATUS"
fi

if [[ "$WORKER_EXISTS" == true ]]; then
  echo "Syncing $TIER witness Worker secrets..."
  (cd "$WITNESS_DIR" && bunx --no-install wrangler secret bulk "$SECRETS_FILE" --env "$TIER")
  if [[ "$XTRACE_WAS_ENABLED" -eq 1 ]]; then set -x; fi
  echo "Publishing $TIER witness Worker..."
  (cd "$WITNESS_DIR" && bunx --no-install wrangler deploy --env "$TIER")
else
  # First publish creates the Worker and SQLite Durable Object before secret
  # upload. Because workers_dev=false and Terraform has not attached the custom
  # domain yet, no external traffic reaches the Worker before secrets land.
  echo "Creating $TIER witness Worker..."
  (cd "$WITNESS_DIR" && bunx --no-install wrangler deploy --env "$TIER")
  echo "Syncing $TIER witness Worker secrets..."
  (cd "$WITNESS_DIR" && bunx --no-install wrangler secret bulk "$SECRETS_FILE" --env "$TIER")
  if [[ "$XTRACE_WAS_ENABLED" -eq 1 ]]; then set -x; fi
fi

MANAGED_SECRETS="$(jq -r 'keys[]' "$SECRETS_FILE")"
DEPLOYED_SECRETS="$(cd "$WITNESS_DIR" && bunx --no-install wrangler secret list --env "$TIER" --format json | jq -r '.[].name')"
while IFS= read -r deployed_secret; do
  [[ -n "$deployed_secret" ]] || continue
  if ! grep -Fqx "$deployed_secret" <<<"$MANAGED_SECRETS"; then
    echo "Removing stale witness secret $deployed_secret"
    (cd "$WITNESS_DIR" && bunx --no-install wrangler secret delete "$deployed_secret" --env "$TIER")
  fi
done <<<"$DEPLOYED_SECRETS"

if [[ "$SKIP_TERRAFORM" == false ]]; then
  "$REPO_ROOT/terraform/scripts/run-witness-stack.sh" "$TIER" "${TERRAFORM_ARGS[@]}"
fi
if [[ "$TIER" == staging ]]; then
  WITNESS_HOSTNAME="witness-staging.${TF_VAR_domain:?}"
else
  WITNESS_HOSTNAME="witness.${TF_VAR_domain:?}"
fi
verify_public_hostname_ready \
  "${TF_VAR_domain:?}" \
  "$WITNESS_HOSTNAME" \
  "/health" \
  "Witness" \
  "apply the $TIER witness stack"
echo "Witness deployment completed ($TIER)."
