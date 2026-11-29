#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/seedFromContinuity.sh <dev|staging|prod>

Seeds a tier's account with the Continuity screenshot dataset, from a fresh
shell. dev is the local API (scripts/dev/runApi.sh) at http://localhost:3001;
staging and prod are the deployed APIs. The account must already exist on
that tier.

The seed passes --roster, so it also seeds the dataset's groups: each group
member gets an account derived from yours, joins your roster, and takes a
seat in your organization. It also passes --accept-terms, which agrees to the
Tearleads Privacy Policy and Terms of Service for each member account it
creates instead of asking you to type yes.

Run it from a terminal: the CLI asks for the account's recovery key, which
does not echo. The seed runs with --key-stdin, which keeps the key in memory
for this run only: nothing is saved, so neither the macOS Keychain nor a
Linux desktop keyring is needed, and the script also runs over SSH, in tmux
or screen, or on a machine with no desktop session.
EOF
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ "$#" -ne 1 ]; then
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

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
cd "$SCRIPT_DIR/../.." || exit 1

bun install
bun run build:runtime
bun run tearleads seed --env "$target" --key-stdin --roster --accept-terms --trace
