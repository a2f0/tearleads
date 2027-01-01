#!/bin/sh
# Shared POSIX shell helpers for the scripts/dev CLI launchers (backup,
# restore, export/restore KeePass and matrix-secrets, and seed scripts).
# Sourced by launchers; not intended to be executed directly.

SEED_TARGET=""
SEED_IDENTITY_ARG=""
SEED_CONSUMED=0

seed_resolve_tier() {
  case "$1" in
    dev) SEED_TARGET=development ;;
    staging) SEED_TARGET=staging ;;
    prod) SEED_TARGET=production ;;
    *) return 1 ;;
  esac
}

# Callers define usage() before invoking seed_init_tier_args <min_args> "$@".
seed_init_tier_args() {
  _seed_min_args=$1
  shift
  if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
    usage
    exit 0
  fi
  if [ "$#" -lt "$_seed_min_args" ] || ! seed_resolve_tier "$1"; then
    usage >&2
    exit 1
  fi
}

# Resolve relative paths from the caller before changing directory to the
# repository root.
seed_absolute_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

seed_require_readable() {
  if [ ! -f "$1" ] || [ ! -r "$1" ]; then
    echo "Cannot read $1." >&2
    exit 1
  fi
}

seed_needs_value() {
  if [ "$2" -eq 0 ]; then
    echo "$1 needs a value." >&2
    exit 1
  fi
}

seed_require_non_empty() {
  if [ -z "$(printf '%s' "$2" | tr -d '[:space:]')" ]; then
    echo "$1 needs a value." >&2
    exit 1
  fi
}

seed_set_identity() {
  if [ -n "$SEED_IDENTITY_ARG" ]; then
    echo "Use --identity only once." >&2
    exit 1
  fi
  seed_require_non_empty "--identity" "$1"
  SEED_IDENTITY_ARG="--identity=$1"
}

seed_reject_managed_flag() {
  case "$1" in
    --env | --env=* | --api-url | --api-url=*)
      echo "$1 does not apply: the tier picks the API." >&2
      exit 1
      ;;
    --key-stdin)
      echo "--key-stdin does not apply: it is the default unless --identity is given." >&2
      exit 1
      ;;
  esac
}

# Handles --identity / --identity=* and managed --env / --api-url /
# --key-stdin flags. Returns 0 (setting SEED_CONSUMED=1 when a separate value
# arg was consumed, else 0) on match, or 1 when the caller should inspect the
# option.
seed_consume_common_option() {
  _seed_common_opt=$1
  _seed_common_rem=$2
  _seed_common_next=$3
  SEED_CONSUMED=0
  case "$_seed_common_opt" in
    --identity)
      seed_needs_value "$_seed_common_opt" "$_seed_common_rem"
      seed_set_identity "$_seed_common_next"
      SEED_CONSUMED=1
      return 0
      ;;
    --identity=*)
      seed_set_identity "${_seed_common_opt#--identity=}"
      return 0
      ;;
    --env | --env=* | --api-url | --api-url=* | --key-stdin)
      seed_reject_managed_flag "$_seed_common_opt"
      ;;
  esac
  return 1
}

seed_run_export_command() {
  _seed_export_script_dir=$1
  _seed_export_command_name=$2
  _seed_export_target=$3
  shift 3

  _seed_name_arg=""
  while [ "$#" -gt 0 ]; do
    _seed_opt=$1
    shift
    if seed_consume_common_option "$_seed_opt" "$#" "${1:-}"; then
      [ "$SEED_CONSUMED" -eq 1 ] && shift
      continue
    fi
    case "$_seed_opt" in
      --name)
        seed_needs_value "$_seed_opt" "$#"
        # Inline, as the CLI refuses a separate value that starts with "-".
        _seed_name_arg="--name=$1"
        shift
        ;;
      --name=*) _seed_name_arg=$_seed_opt ;;
      *)
        echo "Unknown option $_seed_opt; the script takes --name and --identity." >&2
        exit 1
        ;;
    esac
  done

  seed_run_tearleads "$_seed_export_script_dir" "$_seed_export_command_name" "$_seed_export_target" ${_seed_name_arg:+"$_seed_name_arg"}
}

seed_run_tearleads() {
  _seed_script_dir=$1
  _seed_command_name=$2
  shift 2

  cd "$_seed_script_dir/../.." || exit 1
  if [ "$_seed_command_name" = "seed" ]; then
    bun install
  fi
  if [ -n "$SEED_IDENTITY_ARG" ]; then
    bun run tearleads "$_seed_command_name" --env "$SEED_TARGET" "$SEED_IDENTITY_ARG" "$@" --trace
  else
    bun run tearleads "$_seed_command_name" --env "$SEED_TARGET" --key-stdin "$@" --trace
  fi
}

seed_run_tearleads_target() {
  _seed_script_dir=$1
  _seed_command_name=$2
  _seed_target_path=$3
  _seed_auth_mode=$4
  shift 4

  cd "$_seed_script_dir/../.." || exit 1
  if [ -n "$SEED_IDENTITY_ARG" ]; then
    bun run tearleads "$_seed_command_name" "$_seed_target_path" --env "$SEED_TARGET" "$SEED_IDENTITY_ARG" --trace "$@"
    return
  fi
  case "$_seed_auth_mode" in
    key-stdin)
      bun run tearleads "$_seed_command_name" "$_seed_target_path" --env "$SEED_TARGET" --key-stdin --trace "$@"
      ;;
    optional)
      bun run tearleads "$_seed_command_name" "$_seed_target_path" --env "$SEED_TARGET" --trace "$@"
      ;;
    *)
      echo "Invalid auth mode '$_seed_auth_mode' for $_seed_command_name." >&2
      exit 1
      ;;
  esac
}
