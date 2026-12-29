#!/usr/bin/env bash
# Shared Worker secret retention guards sourced by deployApi.sh and
# softResetPreflight.sh so omitted managed secrets fail before migrations,
# maintenance, or data destruction unless their explicit *_RESET=1 flag is set.

WORKER_SECRET_NAMES_LOADED=0
WORKER_SECRET_NAMES=""

# Refuses to proceed when a managed Worker secret is absent from worker.env
# unless its explicit reset flag is set, reusing one `wrangler secret list`.
guard_held_worker_secret() {
  local api_dir="$1"
  local tier="$2"
  local deploy_config="$3"
  local worker_env_file="$4"
  local secret_name="$5"
  local reset_flag="$6"
  local list_hint="$7"
  local held_error="$8"
  if [[ -n "${!secret_name:-}" || "${!reset_flag:-}" == 1 ]]; then
    return 0
  fi
  if [[ "$WORKER_SECRET_NAMES_LOADED" -eq 0 ]]; then
    if ! WORKER_SECRET_NAMES="$(cd "$api_dir" && bunx --no-install wrangler secret list --env "$tier" --config "$deploy_config" --format json | jq -r '.[].name')"; then
      echo "ERROR: Could not list the $tier Worker's secrets to confirm it holds no $secret_name. $list_hint" >&2
      exit 1
    fi
    WORKER_SECRET_NAMES_LOADED=1
  fi
  if grep -Fqx "$secret_name" <<<"$WORKER_SECRET_NAMES"; then
    echo "ERROR: The $tier Worker holds a $secret_name that $worker_env_file lacks. $held_error" >&2
    exit 1
  fi
}

guard_two_factor_worker_secret() {
  guard_held_worker_secret "$1" "$2" "$3" "$4" \
    TWO_FACTOR_SECRET_KEY \
    TWO_FACTOR_SECRET_KEY_RESET \
    "If its API Worker was never published, rerun with TWO_FACTOR_SECRET_KEY_RESET=1." \
    "Restore that file: a new key would leave every enrolled authenticator and recovery code unusable. Only a reset that wipes the database may rerun with TWO_FACTOR_SECRET_KEY_RESET=1."
}

guard_transparency_worker_secrets() {
  guard_held_worker_secret "$1" "$2" "$3" "$4" \
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON \
    TRANSPARENCY_LOG_SIGNING_CONFIG_RESET \
    "If its API Worker was never published, rerun with TRANSPARENCY_LOG_SIGNING_CONFIG_RESET=1." \
    "Restore that file: deleting or rotating live transparency log signing seeds requires a new logId cutover. Only an intentional reset may rerun with TRANSPARENCY_LOG_SIGNING_CONFIG_RESET=1."

  guard_held_worker_secret "$1" "$2" "$3" "$4" \
    TRANSPARENCY_ACTIVE_LOG_ID \
    TRANSPARENCY_ACTIVE_LOG_ID_RESET \
    "If its API Worker was never published, rerun with TRANSPARENCY_ACTIVE_LOG_ID_RESET=1." \
    "Restore that setting so write-path transparency logging does not silently stop. Only an intentional reset or disable may rerun with TRANSPARENCY_ACTIVE_LOG_ID_RESET=1."
}
