# shellcheck shell=bash
# Wait for a newly attached Cloudflare custom domain to publish on the zone's
# authoritative nameservers, then verify HTTPS/TLS reachability with curl pinned
# to the authoritative address (avoiding the recursive resolver's 30-minute
# negative NXDOMAIN cache right after a Terraform apply).

verify_public_hostname_ready() {
  local zone="$1" hostname="$2" path="$3" service_label="$4" stack_hint="$5"
  local nameservers="" attempt address="" nameserver answer found

  command -v dig >/dev/null || {
    echo "Missing required tool: dig" >&2
    return 1
  }

  for attempt in {1..3}; do
    nameservers="$(dig +short NS "$zone" +time=2 +tries=1 | grep -E '^[A-Za-z0-9.-]+\.$' || true)"
    if [[ -n "$nameservers" ]]; then
      break
    fi
    if [[ "$attempt" -lt 3 ]]; then
      sleep 2
    fi
  done
  if [[ -z "$nameservers" ]]; then
    echo "ERROR: Could not look up the $zone nameservers." >&2
    return 1
  fi

  echo "Waiting for the $zone nameservers to publish $hostname ..."
  for attempt in {1..24}; do
    found=""
    for nameserver in $nameservers; do
      answer="$(dig +short A "$hostname" "@$nameserver" +time=2 +tries=1 || true)"
      found="$(grep -m1 -E '^[0-9]+(\.[0-9]+){3}$' <<<"$answer" || true)"
      if [[ -n "$found" ]]; then
        address="$found"
        break
      fi
    done
    if [[ -n "$address" ]]; then
      break
    fi
    if [[ "$attempt" -lt 24 ]]; then
      sleep 5
    fi
  done
  if [[ -z "$address" ]]; then
    echo "ERROR: The $zone nameservers do not publish $hostname; $stack_hint." >&2
    return 1
  fi

  echo "Verifying https://$hostname$path ..."
  curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 \
    --max-time 15 --resolve "$hostname:443:$address" \
    "https://$hostname$path" >/dev/null
  echo "$service_label responds on https://$hostname$path."
}
