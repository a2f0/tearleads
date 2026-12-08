#!/bin/sh
set -eu

usage() {
  cat <<'USAGE'
Usage: scripts/dev/exportMatrixSecrets.sh <dev|staging|prod> <directory> [options]

Writes a folder of a tier's account, as restoreMatrixSecrets.sh restored it,
back out as a matrix-secrets folder, from a fresh shell: one directory per
folder, one .env file per .env file, and one file per passcode holding a
file's Contents. dev is the local API (scripts/dev/runApi.sh) at
http://localhost:3001; staging and prod are the deployed APIs.

<directory> is where to write it, such as ~/github/matrix-secrets. It must be
missing or empty, so nothing is overwritten, and its name picks the folder to
export unless --name does.

Options pass through to `tearleads export-matrix-secrets`, which always runs
with --trace (timestamped progress on stderr; it names documents by position,
but can include folder names):
  --name <folder>     The folder to export: its name under your root, or its
                      ID (default: the directory's name)
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.

Without --identity, run it from a terminal: the CLI asks for the account's
recovery key, which does not echo. By default --key-stdin keeps the recovery
key in memory for this run only: nothing is saved, so neither the macOS
Keychain nor a Linux desktop keyring is needed, and the script also runs over
SSH, in tmux or screen, or on a machine with no desktop session.
USAGE
}

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
# shellcheck source=scripts/dev/seedLauncherLib.sh
. "$SCRIPT_DIR/seedLauncherLib.sh"

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ "$#" -lt 2 ] || ! seed_resolve_tier "$1"; then
  usage >&2
  exit 1
fi
# An empty argument, such as an unset variable, would name the current
# directory.
if [ -z "$2" ]; then
  echo "The script needs the folder to export into; got an empty path." >&2
  exit 1
fi
directory=$(seed_absolute_path "$2")
# Refused here as well as by the CLI, before the build and the recovery key
# prompt, so a full folder costs nothing.
if [ -e "$directory" ] && [ ! -d "$directory" ]; then
  echo "$directory is a file; pass a folder to export into." >&2
  exit 1
fi
if [ -d "$directory" ] && [ -n "$(ls -A -- "$directory")" ]; then
  echo "$directory is not empty; export into a new or empty folder, so nothing is overwritten." >&2
  exit 1
fi
shift 2

name_arg=""
while [ "$#" -gt 0 ]; do
  option=$1
  shift
  case "$option" in
    --name)
      seed_needs_value "$option" "$#"
      # Inline, as the CLI refuses a separate value that starts with "-".
      name_arg="--name=$1"
      shift
      ;;
    --name=*) name_arg=$option ;;
    --identity)
      seed_needs_value "$option" "$#"
      seed_set_identity "$1"
      shift
      ;;
    --identity=*)
      seed_set_identity "${option#--identity=}"
      ;;
    --env | --env=* | --api-url | --api-url=* | --key-stdin)
      seed_reject_managed_flag "$option"
      ;;
    *)
      echo "Unknown option $option; the script takes --name and --identity." >&2
      exit 1
      ;;
  esac
done

seed_run_tearleads "$SCRIPT_DIR" export-matrix-secrets "$directory" ${name_arg:+"$name_arg"}
