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
     and a read-only shared folder owned by a persistent derived collaborator
     account (registered automatically with --accept-terms; no cleanup path).
  2. A .tbu backup archive holding your synced account state (without blobs)
     plus 16 local SQLite refusal and recovery fixtures that stay inert when
     restored and synced online.

Restore the exported .tbu archive in Identity Manager -> Local Data -> Restore
Backup to inspect every refusal and recovery surface locally.

If [output-file] is omitted or is an existing directory, the CLI writes
tearleads-sync-refusals-<timestamp>.tbu into your current directory. Archives
are encrypted by default on every tier so synced account data is never written
to disk unencrypted unintentionally.

Options:
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.
  --no-password       Write an unencrypted dev/staging inspection archive
                      (refused on prod).
  --force             Overwrite an existing output .tbu file.
  --skip-remote       Skip creating remote collaborator and Trash fixtures;
                      only export the local refusal/recovery .tbu archive.

Passes --accept-terms (unless --skip-remote) so creating the collaborator
account works without an interactive prompt.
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

no_password=0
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
    --no-password)
      no_password=1
      set -- "$@" "$option"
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
      echo "Unknown option $option; the script takes --identity, --no-password, --force, and --skip-remote." >&2
      exit 1
      ;;
  esac
done

if [ "$no_password" -eq 1 ] && [ "$SEED_TARGET" = "production" ]; then
  echo "--no-password is not allowed on prod; omit it to export an encrypted archive." >&2
  exit 1
fi

if [ -z "$output_file" ]; then
  output_file="$PWD"
fi

if [ "$skip_remote" -eq 0 ]; then
  seed_run_tearleads "$SCRIPT_DIR" seed-sync-refusals "$output_file" --accept-terms "$@"
else
  seed_run_tearleads "$SCRIPT_DIR" seed-sync-refusals "$output_file" "$@"
fi
