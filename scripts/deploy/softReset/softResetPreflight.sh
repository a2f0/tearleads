#!/usr/bin/env bash
# Preflight/build-only companion. Never deploys, migrates, or captures screenshots.
set -euo pipefail
set +x
TIER="${1:-}"
MODE="${2:-}"
case "$TIER:$MODE" in
  prod:credentials | staging:credentials | prod:transparency-config | staging:transparency-config | \
    prod:worker-secrets | staging:worker-secrets | prod:api | staging:api | \
    prod:web | staging:web | prod:website | staging:website) ;;
  *) echo 'Usage: softResetPreflight.sh <prod|staging> <credentials|transparency-config|worker-secrets|api|web|website>' >&2; exit 1 ;;
esac
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
# shellcheck source=terraform/scripts/common.sh
source "$REPO_ROOT/terraform/scripts/common.sh"
load_secrets_env "$TIER"
_source_optional_env_file "$REPO_ROOT/.secrets/$TIER/planetscale.env"
validate_tf_state_env
validate_cloudflare_env
validate_domain_env
validate_stripe_env "$TIER"
export_wrangler_env
# shellcheck source=packages/api/scripts/sentryBuild.sh
source "$REPO_ROOT/packages/api/scripts/sentryBuild.sh"
configure_api_sentry "$TIER"
# shellcheck source=packages/app-web/scripts/sentryEnv.sh
source "$REPO_ROOT/packages/app-web/scripts/sentryEnv.sh"
configure_sentry_env "$TIER"
if [[ -z "${PLANETSCALE_SERVICE_TOKEN_ID:-}" || -z "${PLANETSCALE_SERVICE_TOKEN:-}" ||
  ${#DOCUMENT_SYNC_CURSOR_HMAC_KEY} -lt 32 || "${BLOB_GC_HEALTHCHECK_URL:-}" != https://* ]]; then
  echo 'Missing PlanetScale, existing cursor signing key, or healthcheck configuration.' >&2
  exit 1
fi
ORGANIZATION="${TF_VAR_planetscale_organization:-tearleads}"
if [[ ! "$TF_VAR_cloudflare_account_id" =~ ^[a-f0-9]{32}$ ||
  ! "$TF_VAR_domain" =~ ^[a-z0-9][a-z0-9.-]+[a-z0-9]$ ||
  ! "$ORGANIZATION" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo 'Invalid account, domain, or organization configuration.' >&2
  exit 1
fi
API_PUBLIC_ORIGIN="https://$(tier_api_hostname "$TIER")"
export API_PUBLIC_ORIGIN
export API_BILLING_RETURN_ORIGINS="${API_BILLING_RETURN_ORIGINS:-https://$(tier_app_hostname "$TIER"),https://$(tier_demo_hostname "$TIER"),https://localhost,http://127.0.0.1:3002}"
case "$MODE" in
  credentials)
    for tool in git bash bun bunx terraform jq aws psql curl dig; do
      command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
    done
    (cd "$REPO_ROOT/packages/api" && bun -e '
      import { readBillingReturnOrigins } from "./src/billing/returnOrigins";
      readBillingReturnOrigins({ ...process.env, NODE_ENV: "production" });
    ') >&2
    WITNESS_FLAG=""
    if [[ -f "$REPO_ROOT/.secrets/$TIER/witness.env" ]]; then
      WITNESS_FLAG=',"hasWitnessEnv":true'
    fi
    if [[ -n "${TRANSPARENCY_ACTIVE_LOG_ID:-}" ]]; then
      if [[ "$TRANSPARENCY_ACTIVE_LOG_ID" =~ [[:space:]\"\\] ]]; then
        echo 'Invalid TRANSPARENCY_ACTIVE_LOG_ID.' >&2
        exit 1
      fi
      printf '{"account":"%s","organization":"%s","domain":"%s","transparencyActiveLogId":"%s"%s}\n' \
        "$TF_VAR_cloudflare_account_id" "$ORGANIZATION" "$TF_VAR_domain" "$TRANSPARENCY_ACTIVE_LOG_ID" "$WITNESS_FLAG"
    else
      printf '{"account":"%s","organization":"%s","domain":"%s"%s}\n' \
        "$TF_VAR_cloudflare_account_id" "$ORGANIZATION" "$TF_VAR_domain" "$WITNESS_FLAG"
    fi
    ;;
  transparency-config)
    if [[ -n "${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}${TRANSPARENCY_WITNESS_CONFIG_JSON:-}${TRANSPARENCY_ACTIVE_LOG_ID:-}" ]]; then
      (
        cd "$REPO_ROOT/packages/api"
        TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}" \
          TRANSPARENCY_WITNESS_CONFIG_JSON="${TRANSPARENCY_WITNESS_CONFIG_JSON:-}" \
          TRANSPARENCY_ACTIVE_LOG_ID="${TRANSPARENCY_ACTIVE_LOG_ID:-}" \
          bun -e 'import { validateTransparencyEnvConfig } from "./src/workflows/transparency/configValidation"; validateTransparencyEnvConfig(process.env);'
      )
    fi
    if [[ -f "$REPO_ROOT/.secrets/$TIER/witness.env" ]]; then
      _source_optional_env_file "$REPO_ROOT/.secrets/$TIER/witness.env"
      (
        cd "$REPO_ROOT/packages/witness"
        WITNESS_SLOTS_JSON="${WITNESS_SLOTS_JSON:-}" \
          WITNESS_ALLOWED_LOGS_JSON="${WITNESS_ALLOWED_LOGS_JSON:-}" \
          TRANSPARENCY_ACTIVE_LOG_ID="${TRANSPARENCY_ACTIVE_LOG_ID:-}" \
          TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="${TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:-}" \
          TRANSPARENCY_WITNESS_CONFIG_JSON="${TRANSPARENCY_WITNESS_CONFIG_JSON:-}" \
          bun scripts/validateWitnessEnv.ts
      )
    fi
    ;;
  website)
    export PUBLIC_ENVIRONMENT=production
    if [[ "$TIER" == staging ]]; then
      export PUBLIC_ENVIRONMENT=staging
      export PUBLIC_STRIPE_CUSTOMER_PORTAL_URL=https://billing.stripe.com/p/login/test_00w7sKaemgcfdhb5lR0x200
    fi
    # The normal prebuild validates existing shared screenshot provenance. It
    # fails on stale/incomplete/dirty captures; do not run a capture here.
    bun run --cwd "$REPO_ROOT/packages/website" build
    ;;
  web)
    bun --no-env-file --config=/dev/null "$REPO_ROOT/packages/core/scripts/validateTransparencyManifestEnv.ts" "$TIER"
    # Clients refuse a log their manifest does not pin, so a stale one in app.env
    # would ship an app that cannot sync. A rebuilt log starts empty. This reads
    # the @tearleads/core bundle, so it follows the runtime build.
    for manifest in BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON VITE_TRANSPARENCY_TRUST_MANIFEST_JSON; do
      [[ -n "${!manifest:-}" ]] || continue
      bun --no-env-file "$REPO_ROOT/packages/api/scripts/exportTransparencyManifest.ts" \
        --tier "$TIER" --genesis-tree-size 0 --verify-env "$manifest" || {
        echo "$manifest does not pin an empty log as worker.env configures it; see docs/keying-design/witnessing.md#rotating-the-log-for-a-reset." >&2
        exit 1
      }
    done
    export NODE_ENV=production APP_WEB_TIER="$TIER"
    export BUN_PUBLIC_API_BASE_URL="$API_PUBLIC_ORIGIN"
    BUN_PUBLIC_WS_URL="wss://$(tier_api_hostname "$TIER")/events"
    export BUN_PUBLIC_WS_URL
    unset SENTRY_AUTH_TOKEN
    for variant in app demo; do
      BUN_PUBLIC_APP_VARIANT="$variant" bun run --cwd "$REPO_ROOT/packages/app-web" build
    done
    ;;
  worker-secrets | api)
    umask 077
    CONFIG="$(mktemp "$REPO_ROOT/packages/api/wrangler.deploy.XXXXXX")"
    mv "$CONFIG" "$CONFIG.jsonc"
    CONFIG="$CONFIG.jsonc"
    trap 'rm -f "$CONFIG"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    if [[ "$MODE" == api ]]; then
      HYPERDRIVE_ID="$("$REPO_ROOT/terraform/scripts/run-postgres-stack.sh" "$TIER" output -raw hyperdrive_id)"
      [[ "$HYPERDRIVE_ID" =~ ^[a-f0-9]{32}$ ]] || { echo 'Invalid Hyperdrive ID.' >&2; exit 1; }
    else
      # Placeholder Hyperdrive ID: `wrangler secret list` validates config schema
      # without touching Terraform state for sibling-tier secret guards.
      HYPERDRIVE_ID="00000000000000000000000000000000"
    fi
    sed "s/HYPERDRIVE_ID_$TIER/$HYPERDRIVE_ID/g" "$REPO_ROOT/packages/api/wrangler.jsonc" >"$CONFIG"
    # shellcheck source=packages/api/scripts/workerSecretGuards.sh
    source "$REPO_ROOT/packages/api/scripts/workerSecretGuards.sh"
    WORKER_ENV_FILE="$REPO_ROOT/.secrets/$TIER/worker.env"
    guard_two_factor_worker_secret "$REPO_ROOT/packages/api" "$TIER" "$CONFIG" "$WORKER_ENV_FILE"
    guard_transparency_worker_secrets "$REPO_ROOT/packages/api" "$TIER" "$CONFIG" "$WORKER_ENV_FILE"
    if [[ "$MODE" == api ]]; then
      cd "$REPO_ROOT/packages/api"
      DEFINES=()
      DEFINES_TEXT="$(bun scripts/workerDefines.ts)"
      while IFS= read -r define; do
        [[ -n "$define" ]] && DEFINES+=(--define "$define")
      done <<<"$DEFINES_TEXT"
      # Do not call build_api_worker here: that helper also uploads Sentry maps.
      bunx --no-install wrangler deploy --dry-run --outdir "$TMPDIR/api-readiness" \
        --env "$TIER" --config "$CONFIG" ${DEFINES[@]+"${DEFINES[@]}"}
      if [[ -f "$REPO_ROOT/.secrets/$TIER/witness.env" ]]; then
        (cd "$REPO_ROOT/packages/witness" &&
          bunx --no-install wrangler deploy --dry-run --outdir "$TMPDIR/witness-readiness" --env "$TIER")
      fi
    fi
    ;;
esac
