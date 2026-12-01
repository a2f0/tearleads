# shellcheck shell=bash
# Worker teardown helpers for the tier destroy scripts.
#
# A complete teardown that stopped part way, or ran before a Worker was ever
# published, finds some Workers already gone. `wrangler delete` fails on those
# with Cloudflare's "This Worker does not exist on this account" error, which
# would stop every rerun at the first missing Worker. delete_worker runs one
# `wrangler delete` command and treats only that error as already deleted;
# every other failure keeps its exit status.

delete_worker() {
  local output status=0
  output="$("$@" 2>&1)" || status=$?
  if [[ "$status" -eq 0 ]]; then
    printf '%s\n' "$output"
    return 0
  fi
  printf '%s\n' "$output" >&2
  if grep -qF 'code: 10090]' <<<"$output"; then
    echo "The Worker is already deleted; continuing."
    return 0
  fi
  return "$status"
}
