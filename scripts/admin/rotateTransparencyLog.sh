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
on. Never reuse an old one: witnesses and clients remember its history.
Witness counts and quorum carry over. All three files are checked against each
other before any is replaced, and the originals are kept as <file>.bak-<time>
beside them, or in --backup-dir.

Only the self-hosted witness (witness.env) rotates here. External witnesses
must accept the new log first; see docs/keying-design/witnessing.md.
USAGE
}

fail() {
  echo "ERROR: $1" >&2
  return 1
}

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

next_log_id() {
  local current="$1" base="$2" epoch="${1#"$2"/r}"
  if [[ "$current" == "$base" ]]; then
    echo "$base/r2"
  elif [[ "$current" == "$base/r$epoch" && "$epoch" =~ ^[1-9][0-9]{0,8}$ ]]; then
    echo "$base/r$((epoch + 1))"
  else
    fail "Cannot pick the log ID after $current; pass --log-id."
  fi
}

# Everything an env file sets besides the transparency settings, to prove a
# rewrite left the rest of the file alone.
other_settings() {
  env -i PATH="$PATH" bash -c '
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
  generated="$(bun "$REPO_ROOT/packages/witness/scripts/generateWitnessEnv.ts" \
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
      bun "$REPO_ROOT/packages/api/scripts/exportTransparencyManifest.ts" \
        --tier "$TIER" --genesis-tree-size 0 --format "$format"
    ) >>"$STAGED/app.env"
  done
}

# Loads the staged files the way the deploys do and checks they agree.
check_staged_files() {
  local file name
  for file in worker.env app.env; do
    if [[ "$(other_settings "$SECRETS/$file")" != "$(other_settings "$STAGED/$file")" ]]; then
      fail "Rewriting $file would change more than its transparency settings; rotate it by hand."
      return 1
    fi
  done
  (
    unset "${TRANSPARENCY_NAMES[@]}"
    for file in app.env worker.env witness.env; do
      _source_env_file "$STAGED/$file"
    done
    bun "$REPO_ROOT/packages/witness/scripts/validateWitnessEnv.ts"
    for name in "${MANIFEST_NAMES[@]}"; do
      [[ -n "${!name:-}" ]] || continue
      bun "$REPO_ROOT/packages/api/scripts/exportTransparencyManifest.ts" \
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
  # The generator writes one log, so rewriting would drop any other.
  for name in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON TRANSPARENCY_WITNESS_CONFIG_JSON; do
    if ! jq -e --arg id "$TRANSPARENCY_ACTIVE_LOG_ID" \
      'length == 1 and .[0].logId == $id' <<<"${!name:-}" >/dev/null 2>&1; then
      fail "$name must hold exactly the active log; rotate other logs by hand."
    fi
  done
  for name in "${MANIFEST_NAMES[@]}"; do
    if [[ -n "${!name:-}" ]] && ! grep -qE "^(export )?$name=" "$SECRETS/app.env"; then
      fail "$name is set outside $SECRETS/app.env; move it there first."
    fi
  done

  local base="transparency.$TF_VAR_domain/v1/$TIER" old_log_id="$TRANSPARENCY_ACTIVE_LOG_ID"
  [[ -n "$log_id" ]] || log_id="$(next_log_id "$old_log_id" "$base")"
  if [[ "$log_id" == "$old_log_id" || "$log_id" != "$base/"?* || "$log_id" == "$base/shards/"* ]]; then
    fail "The new log ID must be a fresh epoch under $base/, not '$log_id'."
  fi

  # Staged beside the originals, so each replacement is one rename.
  STAGED="$(mktemp -d "$SECRETS/.rotate-transparency-log-XXXXXX")"
  trap 'rm -rf "$STAGED"' EXIT
  stage_files "$log_id"
  check_staged_files

  local stamp
  stamp="$(date +%Y%m%d-%H%M%S)"
  backup_dir="${backup_dir:-$SECRETS}"
  for file in worker.env witness.env app.env; do
    cp -p "$SECRETS/$file" "$backup_dir/$file.bak-$stamp"
  done
  # worker.env names the active log, so it goes last: a rotation cut short
  # leaves the old log active, and running this again replaces all three.
  for file in app.env witness.env worker.env; do
    mv -f "$STAGED/$file" "$SECRETS/$file"
  done
  echo "Rotated the $TIER transparency log from $old_log_id to $log_id."
  echo "Originals: $backup_dir/*.bak-$stamp"
  echo "Reset $TIER before any other deploy: its database still holds the old log."
}

main "$@"
