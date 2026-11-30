#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/restoreMatrixSecrets.sh <dev|staging|prod> <directory> [options]

Restores a matrix-secrets folder into a tier's account as a new folder, from
a fresh shell: one folder per directory, one .env file per .env file, and one
passcode per other file. dev is the local API (scripts/dev/runApi.sh) at
http://localhost:3001; staging and prod are the deployed APIs. The account
must already exist on that tier.

<directory> is the matrix-secrets folder, such as ~/github/matrix-secrets, or
one project's folder in it, such as a clone's .secrets link.

Options pass through to `tearleads restore-matrix-secrets`, which always runs
with --trace (timestamped progress on stderr; it names files by position, but
can include folder names, which are the directory names):
  --name <folder>     Name the restore folder (default: the directory's name)
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.

Without --identity, run it from a terminal: the CLI asks for the account's
recovery key, which does not echo. The folder is read on this machine, and
each run makes a new folder, so running it again restores a second copy rather
than updating the first.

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
# An empty argument, such as an unset variable, would name the current
# directory and restore it.
if [ -z "$2" ]; then
  echo "The script needs the matrix-secrets folder; got an empty path." >&2
  exit 1
fi
directory=$(absolute "$2")
# A link to the folder, such as a clone's .secrets, counts as the folder.
if [ ! -d "$directory" ] || [ ! -r "$directory" ] || [ ! -x "$directory" ]; then
  echo "Cannot read the folder $directory." >&2
  exit 1
fi
shift 2

# Rebuild the options in place, taking each value with its flag. Anything
# else is refused here, before the build and the recovery key prompt, so a
# typo costs nothing.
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
      if [ "$remaining" -eq 0 ]; then
        echo "--name needs a value." >&2
        exit 1
      fi
      # Inline, as the CLI refuses a separate value that starts with "-".
      set -- "$@" "--name=$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --name=*) set -- "$@" "$option" ;;
    --identity)
      if [ "$remaining" -eq 0 ]; then
        echo "--identity needs a value." >&2
        exit 1
      fi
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
      echo "Unknown option $option; the script takes --name and --identity." >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
cd "$SCRIPT_DIR/../.." || exit 1

bun install
bun run build:runtime
if [ -n "$identity_arg" ]; then
  bun run tearleads restore-matrix-secrets "$directory" --env "$target" "$identity_arg" --trace "$@"
else
  bun run tearleads restore-matrix-secrets "$directory" --env "$target" --key-stdin --trace "$@"
fi
