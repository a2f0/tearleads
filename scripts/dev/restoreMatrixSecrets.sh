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

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
# shellcheck source=scripts/dev/seedLauncherLib.sh
. "$SCRIPT_DIR/seedLauncherLib.sh"

seed_init_tier_args 2 "$@"
# An empty argument, such as an unset variable, would name the current
# directory and restore it.
if [ -z "$2" ]; then
  echo "The script needs the matrix-secrets folder; got an empty path." >&2
  exit 1
fi
directory=$(seed_absolute_path "$2")
# A link to the folder, such as a clone's .secrets, counts as the folder.
if [ ! -d "$directory" ] || [ ! -r "$directory" ] || [ ! -x "$directory" ]; then
  echo "Cannot read the folder $directory." >&2
  exit 1
fi
shift 2

# Rebuild the options in place, taking each value with its flag. Anything
# else is refused here, before the build and the recovery key prompt, so a
# typo costs nothing.
remaining=$#
while [ "$remaining" -gt 0 ]; do
  option=$1
  shift
  remaining=$((remaining - 1))
  if seed_consume_common_option "$option" "$remaining" "${1:-}"; then
    if [ "$SEED_CONSUMED" -eq 1 ]; then
      shift
      remaining=$((remaining - 1))
    fi
    continue
  fi
  case "$option" in
    --name)
      seed_needs_value "$option" "$remaining"
      # Inline, as the CLI refuses a separate value that starts with "-".
      set -- "$@" "--name=$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --name=*) set -- "$@" "$option" ;;
    *)
      echo "Unknown option $option; the script takes --name and --identity." >&2
      exit 1
      ;;
  esac
done

seed_run_tearleads_target "$SCRIPT_DIR" restore-matrix-secrets "$directory" key-stdin "$@"
