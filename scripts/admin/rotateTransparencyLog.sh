#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/admin/rotateTransparencyLog.sh <staging|prod> [--log-id <id>] [--backup-dir <dir>]

Moves a tier to a fresh transparency log before a reset wipes its database, by
rewriting .secrets/<tier>/worker.env (log ID, signing seeds, witness quorum),
witness.env (witness seeds, allowed log), and the client trust manifests in
app.env together. The database keeps the old log until the reset, so reset the
tier before any other deploy. `bun run soft-reset` runs this itself when the
live database already holds the configured log.

The new log ID defaults to the next epoch: .../v1/<tier>, then /r2, /r3, and so
on. --log-id can only skip ahead, because witnesses and clients remember the
history of every earlier log. Witness counts and quorum carry over. All three
files are checked against each other before any is replaced, and the originals
are kept as <file>.bak-<time> beside them, or in --backup-dir.

Only a quorum of self-hosted witnesses (witness.env) rotates here. External
witnesses must accept the new log first; see docs/keying-design/witnessing.md.
USAGE
}

fail() {
  echo "ERROR: $1" >&2
  return 1
}

# worker.env names the active log, so it is replaced last. After a rotation cut
# short between replacements, restore the printed originals.
ENV_FILES=(app.env witness.env worker.env)
MANIFEST_NAMES=(
  BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON
  VITE_TRANSPARENCY_TRUST_MANIFEST_JSON
)
TRANSPARENCY_NAMES=(
  TRANSPARENCY_ACTIVE_LOG_ID
  TRANSPARENCY_LOG_SIGNING_CONFIG_JSON
  TRANSPARENCY_WITNESS_CONFIG_JSON
  WITNESS_SLOTS_JSON
  WITNESS_ALLOWED_LOGS_JSON
  "${MANIFEST_NAMES[@]}"
)

# The epoch a log ID names: 1 for .../v1/<tier>, N for .../v1/<tier>/rN, and
# nothing for any other ID.
log_epoch() {
  local log_id="$1" base="$2" epoch="${1#"$2"/r}"
  if [[ "$log_id" == "$base" ]]; then
    echo 1
  elif [[ "$log_id" == "$base/r$epoch" && "$epoch" =~ ^[1-9][0-9]{0,8}$ ]]; then
    echo "$epoch"
  fi
}

# The generator writes one log witnessed only by this tier's own slots, so
# rewriting any other configuration would silently drop part of it.
require_one_self_hosted_log() {
  local name slots allowed
  for name in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON TRANSPARENCY_WITNESS_CONFIG_JSON; do
    if ! jq -e --arg id "$TRANSPARENCY_ACTIVE_LOG_ID" \
      'length == 1 and .[0].logId == $id' <<<"${!name:-}" >/dev/null 2>&1; then
      fail "$name must hold exactly the active log; rotate other logs by hand."
      return 1
    fi
  done
  slots="$(_source_env_file "$SECRETS/witness.env" && printf '%s' "${WITNESS_SLOTS_JSON:-}")"
  allowed="$(_source_env_file "$SECRETS/witness.env" && printf '%s' "${WITNESS_ALLOWED_LOGS_JSON:-}")"
  if ! jq -e --arg id "$TRANSPARENCY_ACTIVE_LOG_ID" \
    'length == 1 and .[0].origin == $id' <<<"$allowed" >/dev/null 2>&1; then
    fail "WITNESS_ALLOWED_LOGS_JSON must hold exactly the active log; rotate other logs by hand."
    return 1
  fi
  if ! jq -e '.[0] | keys - ["logId", "maxColludingFaults", "requiredWitnesses", "witnesses"] == []' \
    <<<"$TRANSPARENCY_WITNESS_CONFIG_JSON" >/dev/null 2>&1; then
    fail "TRANSPARENCY_WITNESS_CONFIG_JSON sets an option the generator cannot carry over; rotate it by hand."
    return 1
  fi
  # A policy names a witness by ID, or by a vkey that starts with that ID.
  if ! jq -e -s '
    (.[0][0].witnesses | map(.witnessId // (.vkey | split("+")[0])) | sort) ==
    (.[1] | map(.witnessId) | sort)' \
    <<<"$TRANSPARENCY_WITNESS_CONFIG_JSON $slots" >/dev/null 2>&1; then
    fail "The witness quorum is not exactly witness.env's slots; external witnesses must accept a new log first (docs/keying-design/witnessing.md)."
  fi
}

# Everything an env file sets besides the transparency settings, to prove a
# rewrite left the rest of the file alone. In an empty environment bash can take
# itself for a remote login and run ~/.bashrc, hence --norc.
other_settings() {
  env -i PATH="$PATH" bash --norc -c '
    set -a
    source "$1" >/dev/null
    set +a
    shift
    unset "$@" _ SHLVL
    compgen -e | while IFS= read -r name; do printf "%q\n" "$name=${!name}"; done
  ' bash "$1" "${TRANSPARENCY_NAMES[@]}"
}

# One assignment per line, as the generators write them.
without_settings() {
  local file="$1" pattern
  shift
  pattern="$(IFS='|' && echo "$*")"
  grep -vE "^(export )?($pattern)=|^# \.secrets/[a-z]+/worker\.env \(" "$file" || true
}

# Generates all three files into $STAGED from one set of new keys.
stage_files() {
  local log_id="$1" name format generated witnesses required faults
  read -r witnesses required faults < <(
    jq -r '.[0] | "\(.witnesses | length) \(.requiredWitnesses) \(.maxColludingFaults)"' \
      <<<"$TRANSPARENCY_WITNESS_CONFIG_JSON"
  )
  generated="$(bun --no-env-file "$REPO_ROOT/packages/witness/scripts/generateWitnessEnv.ts" \
    --tier "$TIER" --domain "$TF_VAR_domain" --log-id "$log_id" --generate-log-seeds \
    --slots "$witnesses" --required-witnesses "$required" --max-colluding-faults "$faults")"
  # The witness section ends at the blank line before the worker section.
  printf '%s\n' "${generated%%$'\n\n'*}" >"$STAGED/witness.env"
  {
    without_settings "$SECRETS/worker.env" "${TRANSPARENCY_NAMES[@]}"
    printf '%s\n' "${generated#*$'\n\n'}"
  } >"$STAGED/worker.env"

  without_settings "$SECRETS/app.env" "${MANIFEST_NAMES[@]}" >"$STAGED/app.env"
  for name in "${MANIFEST_NAMES[@]}"; do
    # A tier without a manifest has not opted its clients in; leave it so.
    [[ -n "${!name:-}" ]] || continue
    format=dotenv-web
    [[ "$name" == VITE_* ]] && format=dotenv-capacitor
    (
      _source_env_file "$STAGED/worker.env"
      bun --no-env-file "$REPO_ROOT/packages/api/scripts/exportTransparencyManifest.ts" \
        --tier "$TIER" --genesis-tree-size 0 --format "$format"
    ) >>"$STAGED/app.env"
  done
}

# Loads the staged files the way the deploys do and checks they agree.
check_staged_files() {
  local file name
  for file in "${ENV_FILES[@]}"; do
    if [[ "$(other_settings "$SECRETS/$file")" != "$(other_settings "$STAGED/$file")" ]]; then
      fail "Rewriting $file would change more than its transparency settings; rotate it by hand."
      return 1
    fi
  done
  (
    unset "${TRANSPARENCY_NAMES[@]}"
    for file in "${ENV_FILES[@]}"; do
      _source_env_file "$STAGED/$file"
    done
    bun --no-env-file "$REPO_ROOT/packages/witness/scripts/validateWitnessEnv.ts"
    for name in "${MANIFEST_NAMES[@]}"; do
      [[ -n "${!name:-}" ]] || continue
      bun --no-env-file "$REPO_ROOT/packages/api/scripts/exportTransparencyManifest.ts" \
        --tier "$TIER" --genesis-tree-size 0 --verify-env "$name"
    done
  )
}

main() {
  if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    usage
    return 0
  fi
  TIER="${1:-}"
  case "$TIER" in
    staging | prod) shift ;;
    *)
      usage >&2
      return 1
      ;;
  esac
  local log_id="" backup_dir=""
  while [[ $# -gt 0 ]]; do
    if [[ $# -lt 2 || -z "$2" ]]; then
      usage >&2
      return 1
    fi
    case "$1" in
      --log-id) log_id="$2" ;;
      --backup-dir) backup_dir="$2" ;;
      *)
        usage >&2
        return 1
        ;;
    esac
    shift 2
  done

  # Seeds pass through shell variables from here on, so a traced run
  # (`bash -x`) must not print them.
  set +x
  umask 077
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
  unset "${TRANSPARENCY_NAMES[@]}"
  REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
  # shellcheck source=terraform/scripts/common.sh
  source "$REPO_ROOT/terraform/scripts/common.sh"
  load_secrets_env "$TIER"
  validate_domain_env
  SECRETS="$(CDPATH='' cd -P -- "$REPO_ROOT/.secrets/$TIER" && pwd -P)"

  local file name
  if [[ -z "${TRANSPARENCY_ACTIVE_LOG_ID:-}" ]]; then
    fail "$TIER has no TRANSPARENCY_ACTIVE_LOG_ID to rotate; see docs/keying-design/witnessing.md to set one up."
  fi
  if [[ ! -f "$SECRETS/witness.env" ]]; then
    fail "$TIER has no witness.env, so external witnesses must accept a new log first; see docs/keying-design/witnessing.md."
  fi
  require_one_self_hosted_log
  for name in "${MANIFEST_NAMES[@]}"; do
    if [[ -n "${!name:-}" ]] && ! grep -qE "^(export )?$name=" "$SECRETS/app.env"; then
      fail "$name is set outside $SECRETS/app.env; move it there first."
    fi
  done

  local base="transparency.$TF_VAR_domain/v1/$TIER" old_log_id="$TRANSPARENCY_ACTIVE_LOG_ID"
  local old_epoch new_epoch
  old_epoch="$(log_epoch "$old_log_id" "$base")"
  if [[ -z "$log_id" ]]; then
    [[ -n "$old_epoch" ]] || fail "Cannot pick the log ID after $old_log_id; pass --log-id."
    log_id="$base/r$((old_epoch + 1))"
  fi
  new_epoch="$(log_epoch "$log_id" "$base")"
  if [[ -z "$new_epoch" || "$new_epoch" -le "${old_epoch:-1}" ]]; then
    fail "The new log ID must be $base/r<N>, later than $old_log_id, not '$log_id'."
  fi

  # Staged beside the originals, so each replacement is one rename.
  STAGED="$(mktemp -d "$SECRETS/.rotate-transparency-log-XXXXXX")"
  trap 'rm -rf "$STAGED"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  stage_files "$log_id"
  check_staged_files

  local stamp
  stamp="$(date +%Y%m%d-%H%M%S)"
  backup_dir="${backup_dir:-$SECRETS}"
  for file in "${ENV_FILES[@]}"; do
    cp -p "$SECRETS/$file" "$backup_dir/$file.bak-$stamp"
  done
  echo "Originals: $backup_dir/*.bak-$stamp"
  for file in "${ENV_FILES[@]}"; do
    mv -f "$STAGED/$file" "$SECRETS/$file"
  done
  echo "Rotated the $TIER transparency log from $old_log_id to $log_id."
  echo "Reset $TIER before any other deploy: its database still holds the old log."
}

main "$@"
