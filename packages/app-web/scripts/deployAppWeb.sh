#!/usr/bin/env bash
# Publish the Tearleads app-web and app-demo static bundles as Workers Static
# Assets for one tier. The tier's edge Terraform stack attaches the hostnames.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $(basename "$0") <prod|staging>" >&2
  exit 1
fi

TIER="$1"
case "$TIER" in
  prod | staging) ;;
  *)
    echo "ERROR: unknown app-web deploy tier: $TIER" >&2
    exit 1
    ;;
esac

for name in $(git rev-parse --local-env-vars); do unset "$name"; done
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
APP_WEB_DIR="$REPO_ROOT/packages/app-web"

# shellcheck source=../../../terraform/scripts/common.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/terraform/scripts/common.sh"

load_secrets_env "$TIER"
# shellcheck source=./sentryEnv.sh
# shellcheck disable=SC1091
. "$APP_WEB_DIR/scripts/sentryEnv.sh"
configure_sentry_env "$TIER"
validate_domain_env
validate_stripe_env "$TIER"
export_wrangler_env

# iOS saves an app's passwords to iCloud Keychain, and reads them back, only
# for a host named in the app's `webcredentials:` entitlement whose association
# file names the app: the tier's bundle ID under the Apple team that signs it.
# TEAM_ID is that team in the tier's shared.env, which the release lanes sign
# with unless the caller overrides it.
case "$TIER" in
  prod) IOS_APP_IDENTIFIER=com.tearleads.app ;;
  staging) IOS_APP_IDENTIFIER=com.tearleads.staging.app ;;
esac
if [[ ! "${TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "ERROR: TEAM_ID must be the 10-character Apple team ID that signs $IOS_APP_IDENTIFIER; set it in .secrets/$TIER/shared.env." >&2
  exit 1
fi
IOS_WEB_CREDENTIALS_APP="$TEAM_ID.$IOS_APP_IDENTIFIER"

DOMAIN="${TF_VAR_domain:?}"
API_HOSTNAME="$(tier_api_hostname "$TIER")"
APP_HOSTNAME="$(tier_app_hostname "$TIER")"
DEMO_HOSTNAME="$(tier_demo_hostname "$TIER")"

build_app_web() {
  local variant="$1"
  local label="$2"

  echo "Building $label..."
  (cd "$APP_WEB_DIR" && unset SENTRY_AUTH_TOKEN && \
    NODE_ENV=production \
    APP_WEB_TIER="$TIER" \
    BUN_PUBLIC_APP_VARIANT="$variant" \
    BUN_PUBLIC_API_BASE_URL="https://${API_HOSTNAME}" \
    BUN_PUBLIC_WS_URL="wss://${API_HOSTNAME}/events" \
    BUN_PUBLIC_STRIPE_PUBLISHABLE_KEY="${BUN_PUBLIC_STRIPE_PUBLISHABLE_KEY:-}" \
    BUN_PUBLIC_SENTRY_DSN="${BUN_PUBLIC_SENTRY_DSN:-}" \
    BUN_PUBLIC_SENTRY_ENVIRONMENT="${BUN_PUBLIC_SENTRY_ENVIRONMENT:-}" \
    BUN_PUBLIC_SENTRY_COMMIT="${BUN_PUBLIC_SENTRY_COMMIT:-}" \
    bun run build)
  upload_sentry_source_maps "$APP_WEB_DIR" "$variant"
}

# Stage one build for Wrangler. Builds recreate dist/, so each variant is
# copied aside before the next build. Source maps stay out of the upload, and
# the header file sets the cache policy: the entry document and the service
# worker revalidate on every load, while the hashed chunks, page core and engine
# are immutable. Staging
# also sends noindex with every response. The build's tier tags must match the
# tier being published: a robots tag and no canonical URL on staging, and the
# reverse on production.
stage_assets() {
  local variant="$1"
  local assets_dir="$APP_WEB_DIR/dist-$variant"
  local index="$assets_dir/index.html"

  rm -rf "$assets_dir"
  cp -R "$APP_WEB_DIR/dist" "$assets_dir"
  if [[ "$TIER" == staging ]]; then
    if ! grep -qF '<meta name="robots" content="noindex, nofollow"' "$index" ||
      grep -qF 'rel="canonical"' "$index"; then
      echo "ERROR: The staging $variant build must carry its robots tag and no canonical URL." >&2
      exit 1
    fi
  elif grep -qF 'name="robots"' "$index" || ! grep -qF 'rel="canonical"' "$index"; then
    echo "ERROR: The production $variant build must carry its canonical URL and no robots tag." >&2
    exit 1
  fi
  printf '*.map\n' >"$assets_dir/.assetsignore"
  cat >"$assets_dir/_headers" <<'HEADERS'
/*
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://js.stripe.com https://*.js.stripe.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; font-src 'self' data: blob:; connect-src 'self' https: wss: data: blob:; frame-src 'self' blob: https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: geolocation=(), microphone=()
/
  Cache-Control: no-cache
/index.html
  Cache-Control: no-cache
/sw.js
  Cache-Control: no-cache
/pdfjs/*
  Cache-Control: no-cache
/continuity/*
  Cache-Control: no-cache
/chunk-*
  Cache-Control: public, max-age=31536000, immutable
/bundled-icons-*.json
  Cache-Control: public, max-age=31536000, immutable
/engine/*
  Cache-Control: public, max-age=31536000, immutable
/tearleads-core-*.wasm
  Cache-Control: public, max-age=31536000, immutable
HEADERS
  # The app host names the iOS app for its saved passwords. Apple fetches the
  # file without redirects and reads it as JSON; it has no extension to give
  # the type.
  if [[ "$variant" == app ]]; then
    mkdir -p "$assets_dir/.well-known"
    printf '{"webcredentials":{"apps":["%s"]}}\n' "$IOS_WEB_CREDENTIALS_APP" \
      >"$assets_dir/.well-known/apple-app-site-association"
    printf '/.well-known/apple-app-site-association\n  Content-Type: application/json\n' \
      >>"$assets_dir/_headers"
  fi
  if [[ "$TIER" == staging ]]; then
    printf '/*\n  X-Robots-Tag: noindex, nofollow\n' >>"$assets_dir/_headers"
  fi
}

# A page that loaded just before this deploy, or from an old service worker, can
# still ask for the live release's page core and engine. Publish those files again
# beside the new ones. A failure only means that such a page must reload, so it
# does not stop the deploy; the first deploy of a tier has no live release at all.
keep_live_wasm() {
  local variant="$1"
  local hostname="$2"
  local assets_dir="$APP_WEB_DIR/dist-$variant"
  local live_worker names name kept
  local engine_files='engine-worker\.js|sqlite3\.wasm|tearleads_engine_wasm\.wasm'

  if ! live_worker="$(curl -fsS --max-time 30 "https://$hostname/sw.js")"; then
    echo "WARNING: Could not read the live release of $hostname; not keeping its page core and engine." >&2
    return
  fi
  names="$(grep -oE "\"/(tearleads-core-[a-z0-9]+\.wasm|(engine/[a-z0-9]+/)?($engine_files))\"" <<<"$live_worker" | tr -d '"' | sort -u || true)"
  for name in $names; do
    kept="$assets_dir$name"
    if [[ -e "$kept" ]]; then
      continue
    fi
    mkdir -p "$(dirname "$kept")"
    if ! curl -fsS --max-time 120 -o "$kept" "https://$hostname$name" || [[ ! -s "$kept" ]] ||
      { [[ "$name" == *.wasm ]] && [[ "$(head -c 4 "$kept" | od -An -tx1 | tr -d ' \n')" != 0061736d ]]; }; then
      rm -f "$kept"
      echo "WARNING: Could not download $name from $hostname; not keeping it." >&2
      continue
    fi
    echo "Keeping $name from the live release of $hostname."
  done
}

publish_assets() {
  local variant="$1"
  local label="$2"

  echo "Publishing $label to Cloudflare..."
  (cd "$APP_WEB_DIR" && bun run "deploy:$variant" --env "$TIER")
}

build_app_web "app" "app-web"
stage_assets "app"
keep_live_wasm "app" "$APP_HOSTNAME"
build_app_web "demo" "app-demo"
stage_assets "demo"
keep_live_wasm "demo" "$DEMO_HOSTNAME"

publish_assets "app" "app-web"
publish_assets "demo" "app-demo"

echo "App-web and app-demo deployed ($TIER)."

purge_cloudflare_cache_for_hosts "$DOMAIN" "$APP_HOSTNAME" "$DEMO_HOSTNAME"
