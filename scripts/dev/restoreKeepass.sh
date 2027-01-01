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

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
# shellcheck source=scripts/dev/seedLauncherLib.sh
. "$SCRIPT_DIR/seedLauncherLib.sh"

seed_init_tier_args 2 "$@"
file=$(seed_absolute_path "$2")
seed_require_readable "$file"
shift 2

# Rebuild the options in place, taking each value with its flag and making a
# key file path absolute. Anything else is refused here, before the build and
# the recovery key prompt, so a typo costs nothing.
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
    --key-file)
      seed_needs_value "$option" "$remaining"
      key_file=$(seed_absolute_path "$1")
      shift
      remaining=$((remaining - 1))
      seed_require_readable "$key_file"
      set -- "$@" --key-file "$key_file"
      ;;
    --key-file=*)
      key_file=$(seed_absolute_path "${option#--key-file=}")
      seed_require_readable "$key_file"
      set -- "$@" "--key-file=$key_file"
      ;;
    *)
      echo "Unknown option $option; the script takes --name, --key-file, and --identity." >&2
      exit 1
      ;;
  esac
done

seed_run_tearleads_target "$SCRIPT_DIR" restore-keepass "$file" key-stdin "$@"
