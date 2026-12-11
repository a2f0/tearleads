#!/bin/sh
# Shared POSIX shell helpers for the scripts/dev/seed*.sh launchers,
# exportKeepass.sh, and exportMatrixSecrets.sh. Sourced by launchers; not
# intended to be executed directly.

SEED_TARGET=""
SEED_IDENTITY_ARG=""

seed_resolve_tier() {
  case "$1" in
    dev) SEED_TARGET=development ;;
    staging) SEED_TARGET=staging ;;
    prod) SEED_TARGET=production ;;
    *) return 1 ;;
  esac
}

# Resolve relative paths from the caller before changing directory to the
# repository root.
seed_absolute_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

seed_needs_value() {
  if [ "$2" -eq 0 ]; then
    echo "$1 needs a value." >&2
    exit 1
  fi
}

seed_set_identity() {
  if [ -n "$SEED_IDENTITY_ARG" ]; then
    echo "Use --identity only once." >&2
    exit 1
  fi
  if [ -z "$(printf '%s' "$1" | tr -d '[:space:]')" ]; then
    echo "--identity needs a value." >&2
    exit 1
  fi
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
