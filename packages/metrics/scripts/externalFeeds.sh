# shellcheck shell=bash
# Shared external metrics feed CLI parsing, preflight, argument forwarding, and
# environment wiring for deployMetrics.sh, deployTier.sh, deployEverything.sh,
# and uploadAllReleases.sh. Not executable on its own: source it.

metrics_feeds_init() {
  WITHOUT_REVIEWS=false
  VERIFIED_REVIEWS=""
  WITHOUT_CI=false
  VERIFIED_CI=""
  WITHOUT_DELIVERY=false
  VERIFIED_DELIVERY=""
  WITHOUT_NIGHTLY_PROBES=false
  VERIFIED_NIGHTLY_PROBES=""
  # Read by callers sourcing this library to shift consumed arguments.
  # shellcheck disable=SC2034
  METRICS_FEED_SHIFT=0
  METRICS_FEED_ARGS=()
}

metrics_feeds_try_arg() {
  local allow_verified="$1"
  shift
  local flag="${1:-}"
  # shellcheck disable=SC2034
  METRICS_FEED_SHIFT=0
  case "$flag" in
    --without-reviews)
      WITHOUT_REVIEWS=true
      # shellcheck disable=SC2034
      METRICS_FEED_SHIFT=1
      return 0
      ;;
    --without-ci)
      WITHOUT_CI=true
      # shellcheck disable=SC2034
      METRICS_FEED_SHIFT=1
      return 0
      ;;
    --without-delivery)
      WITHOUT_DELIVERY=true
      # shellcheck disable=SC2034
      METRICS_FEED_SHIFT=1
      return 0
      ;;
    --without-nightly-probes)
      WITHOUT_NIGHTLY_PROBES=true
      # shellcheck disable=SC2034
      METRICS_FEED_SHIFT=1
      return 0
      ;;
  esac
  if [[ "$allow_verified" != true ]]; then
    return 1
  fi
  case "$flag" in
    --verified-reviews-summary | --verified-ci-summary | --verified-delivery-summary | --verified-nightly-probes-summary)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "ERROR: $flag requires a path." >&2
        exit 1
      fi
      case "$flag" in
        --verified-reviews-summary) VERIFIED_REVIEWS="$2" ;;
        --verified-ci-summary) VERIFIED_CI="$2" ;;
        --verified-delivery-summary) VERIFIED_DELIVERY="$2" ;;
        --verified-nightly-probes-summary) VERIFIED_NIGHTLY_PROBES="$2" ;;
      esac
      # shellcheck disable=SC2034
      METRICS_FEED_SHIFT=2
      return 0
      ;;
  esac
  return 1
}

metrics_feeds_preflight() {
  local repo_root="$1"
  local checker="${repo_root}/packages/metrics/scripts/checkExternalFeed.sh"
  if [[ "$WITHOUT_REVIEWS" == false && -z "$VERIFIED_REVIEWS" ]]; then
    VERIFIED_REVIEWS="$("$checker" reviews --print-path)"
  fi
  if [[ "$WITHOUT_CI" == false && -z "$VERIFIED_CI" ]]; then
    VERIFIED_CI="$("$checker" ci --print-path)"
  fi
  if [[ "$WITHOUT_DELIVERY" == false && -z "$VERIFIED_DELIVERY" ]]; then
    VERIFIED_DELIVERY="$("$checker" delivery --print-path)"
  fi
  if [[ "$WITHOUT_NIGHTLY_PROBES" == false && -z "$VERIFIED_NIGHTLY_PROBES" ]]; then
    VERIFIED_NIGHTLY_PROBES="$("$checker" nightly-probes --optional-missing --print-path)"
  fi
}

metrics_feeds_build_args() {
  METRICS_FEED_ARGS=()
  if [[ "$WITHOUT_REVIEWS" == true ]]; then
    METRICS_FEED_ARGS+=(--without-reviews)
  elif [[ -n "$VERIFIED_REVIEWS" ]]; then
    METRICS_FEED_ARGS+=(--verified-reviews-summary "$VERIFIED_REVIEWS")
  fi
  if [[ "$WITHOUT_CI" == true ]]; then
    METRICS_FEED_ARGS+=(--without-ci)
  elif [[ -n "$VERIFIED_CI" ]]; then
    METRICS_FEED_ARGS+=(--verified-ci-summary "$VERIFIED_CI")
  fi
  if [[ "$WITHOUT_DELIVERY" == true ]]; then
    METRICS_FEED_ARGS+=(--without-delivery)
  elif [[ -n "$VERIFIED_DELIVERY" ]]; then
    METRICS_FEED_ARGS+=(--verified-delivery-summary "$VERIFIED_DELIVERY")
  fi
  if [[ "$WITHOUT_NIGHTLY_PROBES" == true ]]; then
    METRICS_FEED_ARGS+=(--without-nightly-probes)
  elif [[ -n "$VERIFIED_NIGHTLY_PROBES" ]]; then
    METRICS_FEED_ARGS+=(--verified-nightly-probes-summary "$VERIFIED_NIGHTLY_PROBES")
  fi
}

_metrics_feed_prepare_one() {
  local repo_root="$1"
  local feed="$2"
  local without="$3"
  local verified="$4"
  local env_path="$5"
  local env_max_age="$6"
  local optional_missing="$7"
  if [[ "$without" == true ]]; then
    unset "$env_path" "$env_max_age"
    return 0
  fi
  if [[ -n "$verified" ]]; then
    if [[ ! -s "$verified" ]]; then
      echo "ERROR: Preflighted ${feed} summary is missing or empty: $verified" >&2
      exit 1
    fi
    verified="$(CDPATH='' cd -P -- "$(dirname -- "$verified")" && pwd -P)/$(basename -- "$verified")"
    bun "$repo_root/packages/metrics/scripts/validateExternalFeed.ts" "$feed" "$verified"
    export "$env_path=$verified"
    unset "$env_max_age"
    return 0
  fi
  local max_age="${!env_max_age:-36}"
  local feed_file
  if [[ "$optional_missing" == true ]]; then
    feed_file="$("$repo_root/packages/metrics/scripts/checkExternalFeed.sh" "$feed" --optional-missing --print-path)"
    if [[ -n "$feed_file" ]]; then
      export "$env_path=$feed_file"
      export "$env_max_age=$max_age"
    else
      unset "$env_path" "$env_max_age"
    fi
  else
    feed_file="$("$repo_root/packages/metrics/scripts/checkExternalFeed.sh" "$feed" --print-path)"
    export "$env_path=$feed_file"
    export "$env_max_age=$max_age"
  fi
}

metrics_feeds_prepare_env() {
  local repo_root="$1"
  _metrics_feed_prepare_one "$repo_root" reviews "$WITHOUT_REVIEWS" "$VERIFIED_REVIEWS" REVIEWS_SUMMARY_PATH REVIEWS_SUMMARY_MAX_AGE_HOURS false
  _metrics_feed_prepare_one "$repo_root" ci "$WITHOUT_CI" "$VERIFIED_CI" CI_TIMINGS_PATH CI_TIMINGS_MAX_AGE_HOURS false
  _metrics_feed_prepare_one "$repo_root" delivery "$WITHOUT_DELIVERY" "$VERIFIED_DELIVERY" DELIVERY_SUMMARY_PATH DELIVERY_SUMMARY_MAX_AGE_HOURS false
  _metrics_feed_prepare_one "$repo_root" nightly-probes "$WITHOUT_NIGHTLY_PROBES" "$VERIFIED_NIGHTLY_PROBES" NIGHTLY_PROBES_PATH NIGHTLY_PROBES_MAX_AGE_HOURS true
}
