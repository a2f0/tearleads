#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/restore.sh <dev|staging|prod> <file.tbu> [options]

Restores a .tbu v19 local backup archive into a saved identity's encrypted
local CLI store for the chosen tier, or inspects the archive without changing
local data.

Options pass through to `tearleads restore`, which always runs with --trace
(timestamped progress on stderr):
  --identity <id>   Select a saved identity (fingerprint prefix or label)
                    instead of the active identity for that tier.
  --inspect         Inspect header and manifest summary without changing local
                    storage (requires no saved identity).
  --force           Replace local data without an interactive prompt.

The saved identity must already be logged in for that tier (`tearleads login`)
unless --inspect is used.
EOF
}

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
# shellcheck source=scripts/dev/seedLauncherLib.sh
. "$SCRIPT_DIR/seedLauncherLib.sh"

if [ "${2:-}" = "-h" ] || [ "${2:-}" = "--help" ]; then
  usage
  exit 0
fi
seed_init_tier_args 2 "$@"
file=$(seed_absolute_path "$2")
seed_require_readable "$file"
shift 2

inspect=0
force=0

remaining=$#
while [ "$remaining" -gt 0 ]; do
  option=$1
  shift
  remaining=$((remaining - 1))
  if [ "$option" = "--key-stdin" ] || [ "$option" = "--ephemeral" ]; then
    echo "$option does not apply: restore writes to a saved identity's local store." >&2
    exit 1
  fi
  if seed_consume_common_option "$option" "$remaining" "${1:-}"; then
    if [ "$SEED_CONSUMED" -eq 1 ]; then
      shift
      remaining=$((remaining - 1))
    fi
    continue
  fi
  case "$option" in
    --inspect)
      inspect=1
      set -- "$@" "$option"
      ;;
    --force)
      force=1
      set -- "$@" "$option"
      ;;
    *)
      echo "Unknown option $option; the script takes --identity, --inspect, and --force." >&2
      exit 1
      ;;
  esac
done

if [ "$inspect" -eq 1 ]; then
  if [ "$force" -eq 1 ]; then
    echo "--inspect cannot be combined with --force." >&2
    exit 1
  fi
  if [ -n "$SEED_IDENTITY_ARG" ]; then
    echo "--inspect cannot be combined with --identity." >&2
    exit 1
  fi
fi

seed_run_tearleads_target "$SCRIPT_DIR" restore "$file" optional "$@"
