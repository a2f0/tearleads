#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/dev/seedFromContinuity.sh <dev|staging|prod> [--identity <id>]

Seeds a tier's account with the Continuity screenshot dataset, from a fresh
shell. dev is the local API (scripts/dev/runApi.sh) at http://localhost:3001;
staging and prod are the deployed APIs. The account must already exist on
that tier.

Options:
  --identity <id>     Sign in with a saved identity (fingerprint prefix or
                      label) from the Keychain or desktop keyring instead of
                      prompting for a one-time key with --key-stdin.

The seed passes --roster, so it also seeds the dataset's groups and shared
folders (including the Family folder's collaborative note and a Family
calendar whose dates are resolved relative to the first seed date and kept on
reruns, plus the Family Photos album container): each group member
gets an account derived from yours, joins your roster, and takes a seat in
your organization. It also passes --accept-terms, which agrees to the
Tearleads Privacy Policy and Terms of Service for each member account it
creates instead of asking you to type yes.

Without --identity, run it from a terminal: the CLI asks for the account's
recovery key, which does not echo, and runs with --key-stdin so nothing is
saved and neither the macOS Keychain nor a Linux desktop keyring is needed
(it also runs over SSH, in tmux or screen, or with no desktop session).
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

while [ "$#" -gt 0 ]; do
  option=$1
  shift
  case "$option" in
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
      echo "Unknown option $option; the script takes --identity." >&2
      exit 1
      ;;
  esac
done

seed_run_tearleads "$SCRIPT_DIR" seed --roster --accept-terms
