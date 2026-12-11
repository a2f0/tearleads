#!/bin/sh
set -eu

usage() {
  cat <<'USAGE'
Usage: scripts/dev/exportKeepass.sh <dev|staging|prod> <file.kdbx> [options]

Writes a folder of a tier's account as a new KeePass database, from a fresh
shell: one group per folder and one entry per passcode, such as a folder
restoreKeepass.sh restored. dev is the local API (scripts/dev/runApi.sh) at
http://localhost:3001; staging and prod are the deployed APIs.

<file.kdbx> is the database to write, such as ~/Passwords.kdbx. It must not
exist yet, so nothing is overwritten, and its name without .kdbx picks the
folder to export unless --name does.

Options pass through to `tearleads export-keepass`, which always runs with
--trace (timestamped progress on stderr; it names documents by position, but
can include folder names):
  --name <folder>     The folder to export: its name under your root, or its
                      ID (default: the file's name without .kdbx)
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.

Run it from a terminal: the CLI asks for the account's recovery key (unless
--identity is given) and then, twice, the new database's master password, and
none of them echoes. By default --key-stdin keeps the recovery key in memory
for this run only: nothing is saved, so neither the macOS Keychain nor a Linux
desktop keyring is needed, and the script also runs over SSH, in tmux or
screen, or on a machine with no desktop session.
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
  echo "The script needs the .kdbx file to export into; got an empty path." >&2
  exit 1
fi
file=$(seed_absolute_path "$2")
# Refused here as well as by the CLI, before the build and the recovery key
# prompt, so an existing file costs nothing.
if [ -e "$file" ] || [ -L "$file" ]; then
  echo "$file already exists; export to a new file, so nothing is overwritten." >&2
  exit 1
fi
folder=$(dirname -- "$file")
if [ ! -d "$folder" ]; then
  echo "No folder at $folder to write $(basename -- "$file") into." >&2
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

seed_run_tearleads "$SCRIPT_DIR" export-keepass "$file" ${name_arg:+"$name_arg"}
