#!/usr/bin/env bash
# Deploy the Tearleads API Worker for one tier.
#
# Runs in order:
#   1. Read the tier's Hyperdrive, migration, and blob storage outputs
#   2. Build the Worker and upload its matching source map to Sentry
#   3. Run database migrations with the migration login
#   4. Provision or verify the active transparency log row when configured
#   5. Sync the Worker's secrets from those outputs and the tier secrets
#   6. Publish that exact Worker with its Hyperdrive binding
#   7. Remove stale Worker secrets after the new code is live
#   8. On TRANSPARENCY_ACTIVE_LOG_ID_RESET=1 opt-out, drain and freeze active
#      transparency log rows after TRANSPARENCY_ACTIVE_LOG_ID has been deleted
#
# Migrations precede the Worker so the schema is never behind the code that
# reads it; the previous Worker keeps serving during the migration, so each
# migration must stay compatible with it (expand now, contract later). The public hostname is attached by the edge
# Terraform stack, which the tier deployment applies afterwards.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $(basename "$0") <staging|prod>" >&2
  exit 1
fi

TIER="$1"
case "$TIER" in
  staging|prod) ;;
  *)
    echo "ERROR: unknown API deploy tier: $TIER" >&2
    exit 1
    ;;
esac

for name in $(git rev-parse --local-env-vars); do unset "$name"; done
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
API_DIR="$REPO_ROOT/packages/api"
if ! git -c core.fsmonitor=false -C "$REPO_ROOT" --git-dir=.git rev-parse HEAD >/dev/null; then
  echo "API deployment requires its own Git checkout: $REPO_ROOT" >&2
  exit 1
fi

# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/terraform/scripts/common.sh"

load_secrets_env "$TIER"
validate_tf_state_env
validate_domain_env
validate_stripe_env "$TIER"
export_wrangler_env

# Secrets pass through shell variables from here until the Worker upload, so a
# traced run (`bash -x`) must not print them; tracing resumes before the
# deploy itself.
XTRACE_WAS_ENABLED=0
if [[ "$-" == *x* ]]; then
  XTRACE_WAS_ENABLED=1
  set +x
fi

# shellcheck source=./sentryBuild.sh
# shellcheck disable=SC1091
. "$API_DIR/scripts/sentryBuild.sh"
configure_api_sentry "$TIER"

# Blob garbage collection pings Healthchecks around every hourly run; a tier
# without a check would fail silently, as the retired timer refused to.
if [[ "${BLOB_GC_HEALTHCHECK_URL:-}" != https://* ]]; then
  echo "ERROR: BLOB_GC_HEALTHCHECK_URL must be an https URL; set it in .secrets/$TIER/healthchecks.env." >&2
  exit 1
fi

# Login challenges bind to the API; browser SDKs may run on any origin.
API_PUBLIC_ORIGIN="https://$(tier_api_hostname "$TIER")"
# Stripe redirects retain a separate allowlist. An explicit tier setting
# replaces these first-party web and native app origins.
if [[ -z "${API_BILLING_RETURN_ORIGINS:-}" ]]; then
  API_BILLING_RETURN_ORIGINS="https://$(tier_app_hostname "$TIER"),https://$(tier_demo_hostname "$TIER"),https://localhost,http://127.0.0.1:3002"
fi
# Validate operator overrides before migrations, secret uploads, or publishing.
(cd "$API_DIR" && API_BILLING_RETURN_ORIGINS="$API_BILLING_RETURN_ORIGINS" bun -e '
  import { readBillingReturnOrigins } from "./src/billing/returnOrigins";
  readBillingReturnOrigins({ ...process.env, NODE_ENV: "production" });
')
if [[ -n "${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}${TRANSPARENCY_WITNESS_CONFIG_JSON:-}${TRANSPARENCY_ACTIVE_LOG_ID:-}" ]]; then
  (cd "$API_DIR" &&
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}" \
    TRANSPARENCY_WITNESS_CONFIG_JSON="${TRANSPARENCY_WITNESS_CONFIG_JSON:-}" \
    TRANSPARENCY_ACTIVE_LOG_ID="${TRANSPARENCY_ACTIVE_LOG_ID:-}" \
    bun -e '
      import { validateTransparencyEnvConfig } from "./src/workflows/transparency/configValidation";
      validateTransparencyEnvConfig(process.env);
    ')
fi

# The cursor HMAC key is generated once per tier and kept beside the other
# tier secrets; rotating it re-verifies every object's history once.
WORKER_ENV_FILE="$REPO_ROOT/.secrets/$TIER/worker.env"
if [[ -z "${DOCUMENT_SYNC_CURSOR_HMAC_KEY:-}" ]]; then
  (
    umask 077
    printf 'export DOCUMENT_SYNC_CURSOR_HMAC_KEY=%s\n' "$(openssl rand -hex 32)" >>"$WORKER_ENV_FILE"
  )
  load_secrets_env "$TIER"
fi
if [[ "${#DOCUMENT_SYNC_CURSOR_HMAC_KEY}" -lt 32 ]]; then
  echo "ERROR: DOCUMENT_SYNC_CURSOR_HMAC_KEY must be at least 32 bytes." >&2
  exit 1
fi

umask 077
CONNECTION_DIR=$(mktemp -d "${TMPDIR:-/tmp}/tearleads-${TIER}-worker-XXXXXX")
DEPLOY_CONFIG=""
trap 'rm -rf "$CONNECTION_DIR"; if [[ -n "$DEPLOY_CONFIG" ]]; then rm -f "$DEPLOY_CONFIG"; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "Reading $TIER database and storage connection outputs..."
"$REPO_ROOT/terraform/scripts/run-postgres-stack.sh" "$TIER" output -json api_connection >"$CONNECTION_DIR/postgres.json"
"$REPO_ROOT/terraform/scripts/run-storage-stack.sh" "$TIER" output -json api_storage >"$CONNECTION_DIR/storage.json"
if ! jq -e --arg bucket "tearleads-blobs-$TIER" \
  --arg endpoint "https://${TF_VAR_cloudflare_account_id:?}.r2.cloudflarestorage.com" '
  .blob_object_store == "s3" and .blob_s3_bucket == $bucket and
  .blob_s3_region == "auto" and .blob_s3_endpoint == $endpoint and
  .blob_s3_force_path_style == true and
  ([.blob_s3_access_key_id, .blob_s3_secret_access_key] | all(type == "string" and length > 0))
  ' "$CONNECTION_DIR/storage.json" >/dev/null; then
  echo "ERROR: Apply the $TIER R2 storage stack before deploying the API." >&2
  exit 1
fi
HYPERDRIVE_ID="$("$REPO_ROOT/terraform/scripts/run-postgres-stack.sh" "$TIER" output -raw hyperdrive_id)"
if [[ ! "$HYPERDRIVE_ID" =~ ^[a-f0-9]{32}$ ]]; then
  echo "ERROR: Apply the $TIER Postgres stack before deploying: hyperdrive_id must be a configuration ID." >&2
  exit 1
fi
# Keep the generated config beside its source so Wrangler resolves main,
# aliases, and module imports identically. Only the selected tier is filled.
DEPLOY_CONFIG="$(mktemp "$API_DIR/wrangler.deploy.XXXXXX")"
mv "$DEPLOY_CONFIG" "$DEPLOY_CONFIG.jsonc"
DEPLOY_CONFIG="$DEPLOY_CONFIG.jsonc"
sed "s/HYPERDRIVE_ID_$TIER/$HYPERDRIVE_ID/g" "$API_DIR/wrangler.jsonc" >"$DEPLOY_CONFIG"

# The two-factor key seals authenticator secrets and keys recovery-code
# hashes, so it must never rotate on a live tier: a new key leaves every
# enrolled authenticator and recovery code unusable. It is generated once per
# tier, before migrations, and only while the Worker holds none. A Worker that
# holds one while worker.env lacks it means the file was lost; restore it.
# TWO_FACTOR_SECRET_KEY_RESET=1 generates one anyway, for a reset that wipes
# the database or a tier whose API Worker was never published.
WORKER_SECRET_NAMES_LOADED=0
WORKER_SECRET_NAMES=""

# Refuses to proceed when a managed Worker secret is absent from worker.env
# unless its explicit reset flag is set, reusing one `wrangler secret list`.
guard_held_worker_secret() {
  local secret_name="$1"
  local reset_flag="$2"
  local list_hint="$3"
  local held_error="$4"
  if [[ -n "${!secret_name:-}" || "${!reset_flag:-}" == 1 ]]; then
    return 0
  fi
  if [[ "$WORKER_SECRET_NAMES_LOADED" -eq 0 ]]; then
    if ! WORKER_SECRET_NAMES="$(cd "$API_DIR" && bunx --no-install wrangler secret list --env "$TIER" --config "$DEPLOY_CONFIG" --format json | jq -r '.[].name')"; then
      echo "ERROR: Could not list the $TIER Worker's secrets to confirm it holds no $secret_name. $list_hint" >&2
      exit 1
    fi
    WORKER_SECRET_NAMES_LOADED=1
  fi
  if grep -Fqx "$secret_name" <<<"$WORKER_SECRET_NAMES"; then
    echo "ERROR: The $TIER Worker holds a $secret_name that $WORKER_ENV_FILE lacks. $held_error" >&2
    exit 1
  fi
}

if [[ -z "${TWO_FACTOR_SECRET_KEY:-}" ]]; then
  guard_held_worker_secret \
    TWO_FACTOR_SECRET_KEY \
    TWO_FACTOR_SECRET_KEY_RESET \
    "If its API Worker was never published, rerun with TWO_FACTOR_SECRET_KEY_RESET=1." \
    "Restore that file: a new key would leave every enrolled authenticator and recovery code unusable. Only a reset that wipes the database may rerun with TWO_FACTOR_SECRET_KEY_RESET=1."
  (
    umask 077
    printf 'export TWO_FACTOR_SECRET_KEY=%s\n' "$(openssl rand -hex 32)" >>"$WORKER_ENV_FILE"
  )
  load_secrets_env "$TIER"
fi
if [[ "${#TWO_FACTOR_SECRET_KEY}" -lt 32 ]]; then
  echo "ERROR: TWO_FACTOR_SECRET_KEY must be at least 32 bytes." >&2
  exit 1
fi

# Transparency log signing seeds sign committed checkpoints for active logs, so
# omitting TRANSPARENCY_LOG_SIGNING_CONFIG_JSON while the Worker already holds
# it would let the post-deploy stale-secret cleanup delete live log keys.
# Deleting or rotating them requires a new logId cutover and its own explicit
# reset flag (independent of TWO_FACTOR_SECRET_KEY_RESET).
guard_held_worker_secret \
  TRANSPARENCY_LOG_SIGNING_CONFIG_JSON \
  TRANSPARENCY_LOG_SIGNING_CONFIG_RESET \
  "If its API Worker was never published, rerun with TRANSPARENCY_LOG_SIGNING_CONFIG_RESET=1." \
  "Restore that file: deleting or rotating live transparency log signing seeds requires a new logId cutover. Only an intentional reset may rerun with TRANSPARENCY_LOG_SIGNING_CONFIG_RESET=1."

# Omitting TRANSPARENCY_ACTIVE_LOG_ID while the Worker already holds it would
# silently disable write-path leaf emission and quarantine any objects mutated
# during the gap once re-enabled. Require an explicit opt-out flag to clear it
# (which also freezes active rows so the same logId cannot be silently reused).
guard_held_worker_secret \
  TRANSPARENCY_ACTIVE_LOG_ID \
  TRANSPARENCY_ACTIVE_LOG_ID_RESET \
  "If its API Worker was never published, rerun with TRANSPARENCY_ACTIVE_LOG_ID_RESET=1." \
  "Restore that setting so write-path transparency logging does not silently stop. Only an intentional reset or disable may rerun with TRANSPARENCY_ACTIVE_LOG_ID_RESET=1."

read_connection() {
  jq -r --arg key "$2" '.[$key] // empty' "$CONNECTION_DIR/$1.json"
}

run_with_migration_postgres() {
  local workdir="$1"
  shift
  (
    if [[ "$-" == *x* ]]; then set +x; fi
    # The shared database module prefers a connection URL over the parts, so an
    # inherited development URL must not steer the migration elsewhere.
    unset DATABASE_URL POSTGRES_URL PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE
    export NODE_ENV=production
    export API_DATABASE=postgres
    export POSTGRES_HOST POSTGRES_PORT POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DATABASE
    POSTGRES_HOST="$(read_connection postgres postgres_host)"
    POSTGRES_PORT="$(read_connection postgres postgres_migration_port)"
    POSTGRES_USER="$(read_connection postgres postgres_migration_user)"
    POSTGRES_PASSWORD="$(read_connection postgres postgres_migration_password)"
    POSTGRES_DATABASE="$(read_connection postgres postgres_db)"
    export POSTGRES_SSL=true
    export POSTGRES_SSL_REJECT_UNAUTHORIZED=true
    cd "$workdir"
    "$@"
  )
}

BUNDLE_DIR="$CONNECTION_DIR/bundle"
GIT_DIR="$REPO_ROOT/.git" GIT_WORK_TREE="$REPO_ROOT" build_api_worker "$API_DIR" "$TIER" "$DEPLOY_CONFIG" "$BUNDLE_DIR"

echo "Running $TIER database migrations..."
run_with_migration_postgres "$REPO_ROOT/packages/api-cli" bun src/index.ts migrate
if [[ -n "${TRANSPARENCY_ACTIVE_LOG_ID:-}" ]]; then
  echo "Provisioning and verifying $TIER active transparency log..."
  TRANSPARENCY_ACTIVE_LOG_ID="$TRANSPARENCY_ACTIVE_LOG_ID" \
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}" \
    TRANSPARENCY_WITNESS_CONFIG_JSON="${TRANSPARENCY_WITNESS_CONFIG_JSON:-}" \
    run_with_migration_postgres "$API_DIR" bun scripts/ensureTransparencyLog.ts
elif [[ "${TRANSPARENCY_ACTIVE_LOG_ID_RESET:-}" == 1 ]]; then
  echo "Checking $TIER active transparency log freeze readiness..."
  TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}" \
    run_with_migration_postgres "$API_DIR" bun scripts/ensureTransparencyLog.ts --check-freeze-ready
else
  run_with_migration_postgres "$API_DIR" bun scripts/ensureTransparencyLog.ts --check-disabled
fi

echo "Syncing $TIER Worker secrets..."
SECRETS_FILE="$CONNECTION_DIR/secrets.json"
# The sandbox flag is written on every deploy so a tier that stops opting in
# cannot keep an earlier "true" secret.
export REVENUECAT_ALLOW_SANDBOX_EVENTS="${REVENUECAT_ALLOW_SANDBOX_EVENTS:-}"
export BLOB_GC_HEALTHCHECK_URL
# Secrets reach jq through its environment, never its argument list, which
# any process on the host can read.
export DOCUMENT_SYNC_CURSOR_HMAC_KEY
export TWO_FACTOR_SECRET_KEY
jq -n \
  --slurpfile storage "$CONNECTION_DIR/storage.json" \
  '
  def optional($name):
    if ((env[$name] // "") | length) > 0 then { ($name): env[$name] } else {} end;
  {
    DOCUMENT_SYNC_CURSOR_HMAC_KEY: env.DOCUMENT_SYNC_CURSOR_HMAC_KEY,
    TWO_FACTOR_SECRET_KEY: env.TWO_FACTOR_SECRET_KEY,
    BLOB_GC_HEALTHCHECK_URL: env.BLOB_GC_HEALTHCHECK_URL,
    BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID: $storage[0].blob_s3_access_key_id,
    BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY: $storage[0].blob_s3_secret_access_key
  }
  + ([
      "API_SENTRY_DSN",
      "REVENUECAT_WEBHOOK_AUTH_HEADER",
      "REVENUECAT_V2_SECRET_KEY",
      "REVENUECAT_PROJECT_ID",
      "REVENUECAT_STRIPE_PUBLIC_API_KEY",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_SYNC_SOLO_PRICE_ID",
      "STRIPE_SYNC_TEAM_5_PRICE_ID",
      "STRIPE_SYNC_TEAM_10_PRICE_ID",
      "TRANSPARENCY_ACTIVE_LOG_ID",
      "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
      "TRANSPARENCY_WITNESS_CONFIG_JSON"
    ] | map(optional(.)) | add)
  + { REVENUECAT_ALLOW_SANDBOX_EVENTS:
        (if ((env.REVENUECAT_ALLOW_SANDBOX_EVENTS // "") | ascii_downcase) == "true"
         then "true" else "false" end) }
  ' >"$SECRETS_FILE"
if ! jq -e 'type == "object" and (to_entries | all(.value | type == "string"))' "$SECRETS_FILE" >/dev/null; then
  echo "ERROR: The Worker secrets file is not a flat object of strings." >&2
  exit 1
fi
(cd "$API_DIR" && bunx --no-install wrangler secret bulk "$SECRETS_FILE" --env "$TIER" --config "$DEPLOY_CONFIG")

echo "Publishing $TIER API Worker..."
if [[ "$XTRACE_WAS_ENABLED" -eq 1 ]]; then
  set -x
fi
(cd "$API_DIR" && bunx --no-install wrangler deploy "$BUNDLE_DIR/index.js" --no-bundle --env "$TIER" --config "$DEPLOY_CONFIG" \
  --var "BLOB_OBJECT_STORE_S3_BUCKET:$(read_connection storage blob_s3_bucket)" \
  --var "BLOB_OBJECT_STORE_S3_REGION:$(read_connection storage blob_s3_region)" \
  --var "BLOB_OBJECT_STORE_S3_ENDPOINT:$(read_connection storage blob_s3_endpoint)" \
  --var "API_PUBLIC_ORIGIN:$API_PUBLIC_ORIGIN" \
  --var "API_CORS_ORIGINS:*" \
  --var "API_BILLING_RETURN_ORIGINS:$API_BILLING_RETURN_ORIGINS")

# Publish the binding first: an older live Worker may still need the old
# database secrets until the new code has been uploaded successfully.
# A secret this deploy no longer sets must not keep an earlier value alive:
# an integration disabled in the tier file has to stay disabled.
echo "Removing $TIER Worker secrets this deploy does not manage..."
MANAGED_SECRETS="$(jq -r 'keys[]' "$SECRETS_FILE")"
DEPLOYED_SECRETS="$(cd "$API_DIR" && bunx --no-install wrangler secret list --env "$TIER" --config "$DEPLOY_CONFIG" --format json | jq -r '.[].name')"
while IFS= read -r deployed_secret; do
  [[ -n "$deployed_secret" ]] || continue
  if ! grep -Fqx "$deployed_secret" <<<"$MANAGED_SECRETS"; then
    echo "Removing stale secret $deployed_secret"
    (cd "$API_DIR" && bunx --no-install wrangler secret delete "$deployed_secret" --env "$TIER" --config "$DEPLOY_CONFIG")
  fi
done <<<"$DEPLOYED_SECRETS"

# Only after TRANSPARENCY_ACTIVE_LOG_ID has been deleted from the live Worker
# (so no further requests enqueue new leaves) drain, sign, and freeze active
# rows atomically under FOR UPDATE.
if [[ -z "${TRANSPARENCY_ACTIVE_LOG_ID:-}" ]] &&
  [[ "${TRANSPARENCY_ACTIVE_LOG_ID_RESET:-}" == 1 ]]; then
  echo "Draining and freezing any active $TIER transparency log rows..."
  (
    if [[ "$-" == *x* ]]; then set +x; fi
    export TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}"
    run_with_migration_postgres "$API_DIR" bun scripts/ensureTransparencyLog.ts --freeze-active
  )
fi

echo "API Worker deployed ($TIER)."
