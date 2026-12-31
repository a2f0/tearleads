#!/usr/bin/env bash
# Shared full-tier deployment orchestrator for Tearleads (staging and prod).
#
# Runs in order:
#   1. Prepare the workspace (locked install, @tearleads/core WASM bundle)
#   2. Prepare the environment's independent R2 storage
#   3. Terraform apply (independent PlanetScale Postgres stack)
#   4. Witness deploy (when .secrets/<tier>/witness.env exists: Worker,
#      secrets, and independent witness domain Terraform)
#   5. API deploy (migrations, Worker secrets, Worker publish)
#   6. App-web deploy (build, upload Sentry maps, Workers Static Assets)
#   7. Terraform apply (edge stack: API, app, and demo hostnames)
#   8. API verification over the public hostname
#   9. Website deploy (build, Wrangler, independent domain Terraform)
#  10. Metrics deploy (build, Wrangler, independent domain Terraform)
#
# The edge stack attaches hostnames to Workers that must already exist, so the
# API and app Workers publish before it runs.
#
# Pass --skip-terraform when a caller already prepared storage, the database,
# the witness domain, the edge hostnames, and the website and metrics domains.
# Pass --without-reviews, --without-ci, --without-delivery, or
# --without-nightly-probes to deploy metrics without specific external feeds.
set -euo pipefail

TIER="${1:-}"
case "$TIER" in
  staging)
    shift
    TIER_TITLE="Staging"
    TIER_PASCAL="Staging"
    ;;
  prod)
    shift
    TIER_TITLE="Production"
    TIER_PASCAL="Production"
    ;;
  *)
    echo "Usage: $0 <staging|prod> [--skip-terraform] [--without-reviews] [--without-ci] [--without-delivery] [--without-nightly-probes]" >&2
    exit 1
    ;;
esac

for name in $(git rev-parse --local-env-vars); do unset "$name"; done
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=packages/metrics/scripts/externalFeeds.sh
# shellcheck disable=SC1091
source "$REPO_ROOT/packages/metrics/scripts/externalFeeds.sh"
metrics_feeds_init

SKIP_TERRAFORM=false

usage() {
  cat <<USAGE
Usage: deploy${TIER_PASCAL}.sh [--skip-terraform] [--without-reviews] [--without-ci] [--without-delivery] [--without-nightly-probes]

Options:
  --skip-terraform          Skip every Terraform apply (storage, database, witness, edge, website, and metrics domains); Workers and assets still deploy.
  --without-reviews         Deploy metrics without the optional external agent-reviews summary.
  --without-ci              Deploy metrics without the optional external CI timings summary.
  --without-delivery        Deploy metrics without the optional external delivery summary.
  --without-nightly-probes  Deploy metrics without the optional external nightly-probes summary.
  -h, --help                Show this help and exit.

Configured Sentry source maps are handled by the API and app-web deploy steps.
Map upload failures stop publication for both the API and web app.
USAGE
}

while [[ $# -gt 0 ]]; do
  if metrics_feeds_try_arg true "$@"; then
    shift "$METRICS_FEED_SHIFT"
    continue
  fi
  case "$1" in
    --skip-terraform)
      SKIP_TERRAFORM=true
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# The API and web releases record this checkout's HEAD. Check it before any
# Terraform apply so an exported tree cannot leave a partially deployed tier.
if ! git -c core.fsmonitor=false -C "$REPO_ROOT" --git-dir=.git rev-parse --verify 'HEAD^{commit}' >/dev/null; then
  echo "Deployment requires its own Git checkout: $REPO_ROOT" >&2
  exit 1
fi

metrics_feeds_preflight "$REPO_ROOT"

# shellcheck source=scripts/lib/stepTimings.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/stepTimings.sh"
# shellcheck source=scripts/lib/secretsStore.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/secretsStore.sh"
step_timings_reset

echo "=== Tearleads ${TIER_TITLE} Deployment ==="
echo ""

# The API and app-web builds load the gitignored @tearleads/core WASM bundle and
# every workspace dependency. Prepare both before any Terraform apply, so a
# checkout pulled since its last install fails here instead of mid-deploy.
step_timings_run "workspace" sh "${REPO_ROOT}/scripts/lib/prepareWorkspace.sh"

if [[ "$SKIP_TERRAFORM" == true ]]; then
  step_timings_skip "storage" --skip-terraform
  step_timings_skip "postgres" --skip-terraform
else
  step_timings_run "storage" "${REPO_ROOT}/terraform/scripts/prepare-storage.sh" "$TIER"
  step_timings_run "postgres" "${REPO_ROOT}/terraform/scripts/prepare-postgres.sh" "$TIER"
fi

secrets_store_link "$REPO_ROOT" >&2 || true
if [[ -f "${REPO_ROOT}/.secrets/${TIER}/witness.env" ]]; then
  if [[ "$SKIP_TERRAFORM" == true ]]; then
    step_timings_run "witness" "${REPO_ROOT}/scripts/deploy/deploy${TIER_PASCAL}Witness.sh" --skip-terraform
  else
    step_timings_run "witness" "${REPO_ROOT}/scripts/deploy/deploy${TIER_PASCAL}Witness.sh"
  fi
else
  step_timings_skip "witness" "no .secrets/${TIER}/witness.env"
fi

step_timings_run "api" "${REPO_ROOT}/packages/api/scripts/deployApi.sh" "$TIER"
step_timings_run "app-web" "${REPO_ROOT}/packages/app-web/scripts/deploy${TIER_PASCAL}AppWeb.sh"
if [[ "$SKIP_TERRAFORM" == true ]]; then
  step_timings_skip "edge" --skip-terraform
else
  step_timings_run "edge" "${REPO_ROOT}/terraform/scripts/run-edge-stack.sh" "$TIER" apply -auto-approve
fi
step_timings_run "api-verify" "${REPO_ROOT}/packages/api/scripts/verifyApi.sh" "$TIER"

METRICS_ARGS=()
if [[ "$SKIP_TERRAFORM" == true ]]; then METRICS_ARGS+=(--skip-terraform); fi
metrics_feeds_build_args
METRICS_ARGS+=("${METRICS_FEED_ARGS[@]+"${METRICS_FEED_ARGS[@]}"}")
if [[ "$SKIP_TERRAFORM" == true ]]; then
  step_timings_run "website" "${REPO_ROOT}/scripts/deploy/deploy${TIER_PASCAL}Website.sh" --skip-terraform
else
  step_timings_run "website" "${REPO_ROOT}/scripts/deploy/deploy${TIER_PASCAL}Website.sh"
fi
step_timings_run "metrics" "${REPO_ROOT}/scripts/deploy/deploy${TIER_PASCAL}Metrics.sh" "${METRICS_ARGS[@]+"${METRICS_ARGS[@]}"}"

echo "=== Deployment finished ==="
echo "All steps succeeded."
echo ""
step_timings_summary
