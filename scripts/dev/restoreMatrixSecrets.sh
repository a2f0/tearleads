#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/restoreMatrixSecrets.sh <dev|staging|prod> <directory> [options]

Logs the `tearleads` CLI in to a tier and restores a matrix-secrets folder
into the account as a new folder, from a fresh shell: one folder per
directory, one .env file per .env file, and one passcode per other file. dev
is the local API (scripts/dev/runApi.sh) at http://localhost:3001; staging
and prod are the deployed APIs. The account must already exist on that tier.

<directory> is the matrix-secrets folder, such as ~/github/matrix-secrets, or
one project's folder in it, such as a clone's .secrets link.

Options pass through to `tearleads restore-matrix-secrets`, which always runs
with --trace (timestamped progress on stderr; it names files by position, but
can include folder names, which are the directory names):
  --name <folder>     Name the restore folder (default: the directory's name)

Run it from a terminal: the CLI asks for the account's recovery key, which
does not echo. The folder is read on this machine, and each run makes a new
folder, so running it again restores a second copy rather than updating the
first.

The CLI keeps its recovery key in the macOS login Keychain, which is locked
in a shell that is not part of the desktop session (SSH, tmux, screen).
`security` prompts for the macOS login password. On Linux the CLI keeps the
key in the desktop keyring, which logging in to the desktop unlocks, so the
unlock is skipped there; run the script from a terminal in that session.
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
# else is refused here, before the Keychain prompt, the build, and the login,
# so a typo costs nothing.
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
    --env | --env=* | --api-url | --api-url=* | --key-stdin)
      echo "$option does not apply: the tier picks the API," \
        "and the login is saved in the Keychain." >&2
      exit 1
      ;;
    *)
      echo "Unknown option $option; the script takes --name." >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
cd "$SCRIPT_DIR/../.." || exit 1

if [ "$(uname -s)" = "Darwin" ]; then
  security unlock-keychain
else
  echo "Not macOS; skipping the login Keychain unlock."
fi

bun install
bun run build:runtime
bun run tearleads login --env "$target"
bun run tearleads restore-matrix-secrets "$directory" --env "$target" --trace "$@"
