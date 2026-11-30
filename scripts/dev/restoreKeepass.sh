#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/restoreKeepass.sh <dev|staging|prod> <file.kdbx> [options]

Restores a KeePass database into a tier's account as a new folder of
passcodes, from a fresh shell. dev is the local API (scripts/dev/runApi.sh) at
http://localhost:3001; staging and prod are the deployed APIs. The account
must already exist on that tier.

Options pass through to `tearleads restore-keepass`, which always runs with
--trace (timestamped progress on stderr; it can include folder names):
  --name <folder>     Name the restore folder (default: the database's name)
  --key-file <path>   The database's key file, if it has one
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.

Without --identity, run it from a terminal: the CLI asks for the account's
recovery key, then the database's master password, and neither echoes. Each
run makes a new folder, so running it again restores a second copy rather than
updating the first.

By default --key-stdin keeps the recovery key in memory for this run only:
nothing is saved, so neither the macOS Keychain nor a Linux desktop keyring is
needed, and the script also runs over SSH, in tmux or screen, or on a machine
with no desktop session.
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

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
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

# Rebuild the options in place, taking each value with its flag and making a
# key file path absolute. Anything else is refused here, before the build and
# the recovery key prompt, so a typo costs nothing.
needs_value() {
  if [ "$2" -eq 0 ]; then
    echo "$1 needs a value." >&2
    exit 1
  fi
}

identity_arg=""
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
    --name)
      needs_value "$option" "$remaining"
      # Inline, as the CLI refuses a separate value that starts with "-".
      set -- "$@" "--name=$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --name=*) set -- "$@" "$option" ;;
    --key-file)
      needs_value "$option" "$remaining"
      key_file=$(absolute "$1")
      shift
      remaining=$((remaining - 1))
      require_readable "$key_file"
      set -- "$@" --key-file "$key_file"
      ;;
    --key-file=*)
      key_file=$(absolute "${option#--key-file=}")
      require_readable "$key_file"
      set -- "$@" "--key-file=$key_file"
      ;;
    --identity)
      needs_value "$option" "$remaining"
      set_identity "$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --identity=*)
      set_identity "${option#--identity=}"
      ;;
    --env | --env=* | --api-url | --api-url=*)
      echo "$option does not apply: the tier picks the API." >&2
      exit 1
      ;;
    --key-stdin)
      echo "--key-stdin does not apply: it is the default unless --identity is given." >&2
      exit 1
      ;;
    *)
      echo "Unknown option $option; the script takes --name, --key-file, and --identity." >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
cd "$SCRIPT_DIR/../.." || exit 1

bun install
bun run build:runtime
if [ -n "$identity_arg" ]; then
  bun run tearleads restore-keepass "$file" --env "$target" "$identity_arg" --trace "$@"
else
  bun run tearleads restore-keepass "$file" --env "$target" --key-stdin --trace "$@"
fi
