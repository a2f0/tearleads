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
if [ "$#" -lt 1 ]; then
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
shift 1

output_file=""
if [ "$#" -gt 0 ]; then
  case "$1" in
    -*) ;;
    *)
      output_file=$(absolute "$1")
      shift 1
      ;;
  esac
fi

needs_value() {
  if [ "$2" -eq 0 ]; then
    echo "$1 needs a value." >&2
    exit 1
  fi
}

identity_arg=""
offline=0
ephemeral=0
has_org=0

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
    --identity)
      needs_value "$option" "$remaining"
      set_identity "$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --identity=*)
      set_identity "${option#--identity=}"
      ;;
    --org)
      needs_value "$option" "$remaining"
      if [ -z "$(printf '%s' "$1" | tr -d '[:space:]')" ]; then
        echo "--org needs a value." >&2
        exit 1
      fi
      has_org=1
      set -- "$@" "--org=$1"
      shift
      remaining=$((remaining - 1))
      ;;
    --org=*)
      if [ -z "$(printf '%s' "${option#--org=}" | tr -d '[:space:]')" ]; then
        echo "--org needs a value." >&2
        exit 1
      fi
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
    --env | --env=* | --api-url | --api-url=*)
      echo "$option does not apply: the tier picks the API." >&2
      exit 1
      ;;
    --key-stdin)
      echo "--key-stdin does not apply: it is the default unless --identity or --offline is given." >&2
      exit 1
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
# working directory rather than packages/cli.
if [ -z "$output_file" ]; then
  output_file="$PWD"
fi

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
cd "$SCRIPT_DIR/../.." || exit 1

bun install
bun run build:runtime
if [ -n "$identity_arg" ]; then
  bun run tearleads backup "$output_file" --env "$target" "$identity_arg" --trace "$@"
elif [ "$offline" -eq 1 ]; then
  bun run tearleads backup "$output_file" --env "$target" --trace "$@"
else
  bun run tearleads backup "$output_file" --env "$target" --key-stdin --trace "$@"
fi
