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

# The CLI runs from packages/cli, so paths given from here must be absolute.
absolute() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

require_readable() {
  if [ ! -f "$1" ] || [ ! -r "$1" ]; then
    echo "Cannot read $1." >&2
    exit 1
  fi
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] || [ "${2:-}" = "-h" ] || [ "${2:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ "$#" -lt 2 ]; then
  usage >&2
  exit 1
fi

case "$1" in
  dev) target=development ;;
  staging) target=staging ;;
  prod) target=production ;;
  *)
    usage >&2
    exit 1
    ;;
esac
file=$(absolute "$2")
require_readable "$file"
shift 2

needs_value() {
  if [ "$2" -eq 0 ]; then
    echo "$1 needs a value." >&2
    exit 1
  fi
}

identity_arg=""
inspect=0
force=0

set_identity() {
  if [ -n "$identity_arg" ]; then
    echo "Use --identity only once." >&2
    exit 1
  fi
  if [ -z "$(printf '%s' "$1" | tr -d '[:space:]')" ]; then
    echo "--identity needs a value." >&2
    exit 1
  fi
  identity_arg="--identity=$1"
}

remaining=$#
while [ "$remaining" -gt 0 ]; do
  option=$1
  shift
  remaining=$((remaining - 1))
  case "$option" in
    --identity)
      needs_value "$option" "$remaining"
      set_identity "$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --identity=*)
      set_identity "${option#--identity=}"
      ;;
    --inspect)
      inspect=1
      set -- "$@" "$option"
      ;;
    --force)
      force=1
      set -- "$@" "$option"
      ;;
    --env | --env=* | --api-url | --api-url=*)
      echo "$option does not apply: the tier picks the API." >&2
      exit 1
      ;;
    --key-stdin | --ephemeral)
      echo "$option does not apply: restore writes to a saved identity's local store." >&2
      exit 1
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
  if [ -n "$identity_arg" ]; then
    echo "--inspect cannot be combined with --identity." >&2
    exit 1
  fi
fi

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
cd "$SCRIPT_DIR/../.." || exit 1

bun install
bun run build:runtime
if [ -n "$identity_arg" ]; then
  bun run tearleads restore "$file" --env "$target" "$identity_arg" --trace "$@"
else
  bun run tearleads restore "$file" --env "$target" --trace "$@"
fi
