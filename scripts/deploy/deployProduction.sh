#!/usr/bin/env bash
# Full prod deployment for Tearleads
#
# Runs in order:
#   1. Prepare the workspace (locked install, @tearleads/core WASM bundle)
#   2. Prepare the environment's independent R2 storage
#   3. Terraform apply (independent PlanetScale Postgres stack)
#   4. API deploy (migrations, Worker secrets, Worker publish)
#   5. App-web deploy (build, upload Sentry maps, Workers Static Assets)
#   6. Terraform apply (edge stack: API, app, and demo hostnames)
#   7. API verification over the public hostname
#   8. Website deploy (build, Wrangler, independent domain Terraform)
#   9. Metrics deploy (build, Wrangler, independent domain Terraform)
#
# The edge stack attaches hostnames to Workers that must already exist, so the
# API and app Workers publish before it runs.
#
# Pass --skip-terraform when a caller already prepared storage, the database,
# the edge hostnames, and the website and metrics domains.

set -euo pipefail

for name in $(git rev-parse --local-env-vars); do unset "$name"; done
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"

SKIP_TERRAFORM=false

usage() {
  cat <<USAGE
Usage: $(basename "$0") [--skip-terraform]

Options:
  --skip-terraform  Skip every Terraform apply (storage, database, edge, and website domains); Workers and assets still deploy.
  -h, --help        Show this help and exit.

Configured Sentry source maps are handled by the API and app-web deploy steps.
Map upload failures stop publication for both the API and web app.
USAGE
}

while [[ $# -gt 0 ]]; do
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

# shellcheck source=scripts/lib/stepTimings.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/stepTimings.sh"
step_timings_reset

echo "=== Tearleads Production Deployment ==="
echo ""

# The API and app-web builds load the gitignored @tearleads/core WASM bundle and
# every workspace dependency. Prepare both before any Terraform apply, so a
# checkout pulled since its last install fails here instead of mid-deploy.
step_timings_run "workspace" sh "${REPO_ROOT}/scripts/lib/prepareWorkspace.sh"

if [[ "$SKIP_TERRAFORM" == true ]]; then
  step_timings_skip "storage" --skip-terraform
  step_timings_skip "postgres" --skip-terraform
else
  step_timings_run "storage" "${REPO_ROOT}/terraform/scripts/prepare-storage.sh" prod
  step_timings_run "postgres" "${REPO_ROOT}/terraform/scripts/prepare-postgres.sh" prod
fi

step_timings_run "api" "${REPO_ROOT}/packages/api/scripts/deployApi.sh" prod
step_timings_run "app-web" "${REPO_ROOT}/packages/app-web/scripts/deployProductionAppWeb.sh"
if [[ "$SKIP_TERRAFORM" == true ]]; then
  step_timings_skip "edge" --skip-terraform
else
  step_timings_run "edge" "${REPO_ROOT}/terraform/scripts/run-edge-stack.sh" prod apply -auto-approve
fi
step_timings_run "api-verify" "${REPO_ROOT}/packages/api/scripts/verifyApi.sh" prod
if [[ "$SKIP_TERRAFORM" == true ]]; then
  step_timings_run "website" "${REPO_ROOT}/scripts/deploy/deployProductionWebsite.sh" --skip-terraform
  step_timings_run "metrics" "${REPO_ROOT}/scripts/deploy/deployProductionMetrics.sh" --skip-terraform
else
  step_timings_run "website" "${REPO_ROOT}/scripts/deploy/deployProductionWebsite.sh"
  step_timings_run "metrics" "${REPO_ROOT}/scripts/deploy/deployProductionMetrics.sh"
fi

echo "=== Deployment finished ==="
echo "All steps succeeded."
echo ""
step_timings_summary
