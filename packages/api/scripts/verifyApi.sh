#!/usr/bin/env bash
# Confirm the tier's public API hostname answers from the deployed Worker.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $(basename "$0") <staging|prod>" >&2
  exit 1
fi
TIER="$1"
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/terraform/scripts/common.sh"
load_secrets_env "$TIER"
validate_domain_env

API_HOSTNAME="$(tier_api_hostname "$TIER")"
ZONE="${TF_VAR_domain:?}"

# A deploy verifies moments after the edge stack attaches the hostname. Asked
# through this machine's resolver before the record is published, the lookup
# caches the hostname's absence for the zone's 30-minute negative TTL, far
# beyond any retry here. The zone's own nameservers do not cache, so wait for
# them to publish the record and pin curl to their answer; Cloudflare still
# routes the request, and checks its certificate, by the hostname.
# Each query is bounded so an unreachable server cannot stretch the wait. A
# failed `dig +short` prints its ";;" diagnostic on stdout, so only answer-
# shaped lines count.
command -v dig >/dev/null || { echo "Missing required tool: dig" >&2; exit 1; }
# The API is already live here, so one dropped reply must not fail the step.
NAMESERVERS=""
for attempt in {1..3}; do
  NAMESERVERS="$(dig +short NS "$ZONE" +time=2 +tries=1 | grep -E '^[A-Za-z0-9.-]+\.$' || true)"
  if [[ -n "$NAMESERVERS" ]]; then
    break
  fi
  if [[ "$attempt" -lt 3 ]]; then
    sleep 2
  fi
done
if [[ -z "$NAMESERVERS" ]]; then
  echo "ERROR: Could not look up the $ZONE nameservers." >&2
  exit 1
fi

authoritative_address() {
  local nameserver answer address
  for nameserver in $NAMESERVERS; do
    answer="$(dig +short A "$API_HOSTNAME" "@$nameserver" +time=2 +tries=1 || true)"
    address="$(grep -m1 -E '^[0-9]+(\.[0-9]+){3}$' <<<"$answer" || true)"
    if [[ -n "$address" ]]; then
      printf '%s\n' "$address"
      return 0
    fi
  done
  return 1
}

echo "Waiting for the $ZONE nameservers to publish $API_HOSTNAME ..."
API_ADDRESS=""
for attempt in {1..24}; do
  if API_ADDRESS="$(authoritative_address)"; then
    break
  fi
  if [[ "$attempt" -lt 24 ]]; then
    sleep 5
  fi
done
if [[ -z "$API_ADDRESS" ]]; then
  echo "ERROR: The $ZONE nameservers do not publish $API_HOSTNAME; apply the $TIER edge stack." >&2
  exit 1
fi

echo "Verifying https://$API_HOSTNAME/ ..."
curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 \
  --max-time 15 --resolve "$API_HOSTNAME:443:$API_ADDRESS" \
  "https://$API_HOSTNAME/" >/dev/null
echo "API responds on https://$API_HOSTNAME/."
