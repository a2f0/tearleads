#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/backup.sh <dev|staging|prod> [output-file] [options]

Exports a Tearleads account to a streamed .tbu v19 backup archive from a fresh
shell. dev is the local API (scripts/dev/runApi.sh) at http://localhost:3001;
staging and prod are the deployed APIs.

If [output-file] is omitted or is an existing directory, the CLI generates a
timestamped .tbu filename automatically.

Options pass through to `tearleads backup`, which always runs with --trace
(timestamped progress on stderr):
  --identity <id>   Use a saved identity (fingerprint prefix or label) from the
                    Keychain or desktop keyring instead of prompting for a
                    one-time recovery key with --key-stdin.
  --offline         Export from the active (or --identity) saved local store
                    without contacting the API.
  --no-blobs        Omit attachment bytes from the archive.
  --no-password     Export an unencrypted backup archive.
  --force           Overwrite an existing output file.
  --org <id>        Sync only the named organization before exporting.
  --ephemeral       Sync into an in-memory database and leave no local store.

By default (online without --identity), --key-stdin keeps the recovery key in
memory for this run only: run it from a terminal so it can prompt for the
recovery key and backup password without echo.
EOF
}

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
# shellcheck source=scripts/dev/seedLauncherLib.sh
. "$SCRIPT_DIR/seedLauncherLib.sh"

seed_init_tier_args 1 "$@"
shift 1

output_file=""
if [ "$#" -gt 0 ]; then
  case "$1" in
    -*) ;;
    *)
      output_file=$(seed_absolute_path "$1")
      shift 1
      ;;
  esac
fi

offline=0
ephemeral=0
has_org=0

remaining=$#
while [ "$remaining" -gt 0 ]; do
  option=$1
  shift
  remaining=$((remaining - 1))
  if [ "$option" = "--key-stdin" ]; then
    echo "--key-stdin does not apply: it is the default unless --identity or --offline is given." >&2
    exit 1
  fi
  if seed_consume_common_option "$option" "$remaining" "${1:-}"; then
    if [ "$SEED_CONSUMED" -eq 1 ]; then
      shift
      remaining=$((remaining - 1))
    fi
    continue
  fi
  case "$option" in
    --org)
      seed_needs_value "$option" "$remaining"
      seed_require_non_empty "--org" "$1"
      has_org=1
      set -- "$@" "--org=$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --org=*)
      seed_require_non_empty "--org" "${option#--org=}"
      has_org=1
      set -- "$@" "$option"
      ;;
    --offline)
      offline=1
      set -- "$@" "$option"
      ;;
    --ephemeral)
      ephemeral=1
      set -- "$@" "$option"
      ;;
    --no-blobs | --no-password | --force)
      set -- "$@" "$option"
      ;;
    *)
      echo "Unknown option $option; the script takes --identity, --offline, --no-blobs, --no-password, --force, --org, and --ephemeral." >&2
      exit 1
      ;;
  esac
done

if [ "$offline" -eq 1 ]; then
  if [ "$ephemeral" -eq 1 ]; then
    echo "--offline cannot be combined with --ephemeral." >&2
    exit 1
  fi
  if [ "$has_org" -eq 1 ]; then
    echo "--offline cannot be combined with --org." >&2
    exit 1
  fi
fi

# When [output-file] is omitted, write the default .tbu file to the caller's
# working directory rather than the repository root.
if [ -z "$output_file" ]; then
  output_file="$PWD"
fi

auth_mode=key-stdin
if [ "$offline" -eq 1 ]; then
  auth_mode=optional
fi
seed_run_tearleads_target "$SCRIPT_DIR" backup "$output_file" "$auth_mode" "$@"
