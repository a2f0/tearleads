#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/seedSyncRefusals.sh <dev|staging|prod> [output-file] [options]

Seeds representative sync refusal and recovery states so you can inspect and
exercise them in the Explorer, Outgoing, Recovery, Document Info, Sync Status
tray, and System Monitor UIs. dev is the local API (scripts/dev/runApi.sh) at
http://localhost:3001; staging and prod are the deployed APIs.

What it creates:
  1. Live remote states on the target API (unless --skip-remote): a "Sync
     Refusals" folder with a guide note, a trashed document and trashed folder,
     and a read-only shared folder owned by a derived collaborator account.
  2. A .tbu backup archive holding realistic local SQLite refusal and recovery
     states (orphaned active-org and detached-org documents, detached retained
     folders and pending folder moves, remotely_purged with preserved offline
     edits, write_access_denied, two_factor_required, request_too_large,
     rekey_attempts_exhausted, incoming_update_quarantined with voided updates
     and peer preemptions, refused document moves, and blocked folder creates).

Restore the exported .tbu archive in Identity Manager -> Local Data -> Restore
Backup to inspect every refusal and recovery surface locally.

If [output-file] is omitted or is an existing directory, the CLI writes
tearleads-sync-refusals-<timestamp>.tbu into your current directory.

Options:
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.
  --encrypt           Prompt for a backup password instead of writing an
                      unencrypted (--no-password) dev inspection archive.
  --force             Overwrite an existing output .tbu file.
  --skip-remote       Skip creating remote collaborator and Trash fixtures;
                      only export the local refusal/recovery .tbu archive.

Passes --accept-terms so creating the collaborator account works without an
interactive prompt.
EOF
}

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
# shellcheck source=scripts/dev/seedLauncherLib.sh
. "$SCRIPT_DIR/seedLauncherLib.sh"

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ "$#" -lt 1 ] || ! seed_resolve_tier "$1"; then
  usage >&2
  exit 1
fi
shift

output_file=""
if [ "$#" -gt 0 ]; then
  case "$1" in
    -*) ;;
    *)
      output_file=$(seed_absolute_path "$1")
      shift
      ;;
  esac
fi

encrypt=0
skip_remote=0
remaining=$#
while [ "$remaining" -gt 0 ]; do
  option=$1
  shift
  remaining=$((remaining - 1))
  case "$option" in
    --identity)
      seed_needs_value "$option" "$remaining"
      seed_set_identity "$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --identity=*)
      seed_set_identity "${option#--identity=}"
      ;;
    --encrypt)
      encrypt=1
      ;;
    --force)
      set -- "$@" "$option"
      ;;
    --skip-remote)
      skip_remote=1
      set -- "$@" "$option"
      ;;
    --env | --env=* | --api-url | --api-url=* | --key-stdin)
      seed_reject_managed_flag "$option"
      ;;
    *)
      echo "Unknown option $option; the script takes --identity, --encrypt, --force, and --skip-remote." >&2
      exit 1
      ;;
  esac
done

if [ -z "$output_file" ]; then
  output_file="$PWD"
fi

if [ "$encrypt" -eq 0 ]; then
  set -- "$@" --no-password
fi

if [ "$skip_remote" -eq 0 ]; then
  seed_run_tearleads "$SCRIPT_DIR" seed-sync-refusals "$output_file" --accept-terms "$@"
else
  seed_run_tearleads "$SCRIPT_DIR" seed-sync-refusals "$output_file" "$@"
fi
