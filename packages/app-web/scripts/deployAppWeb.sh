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

WORK_DIR="$(mktemp -d)"
cleanup_work_dir() {
  rm -rf "$WORK_DIR"
}
trap cleanup_work_dir EXIT

build_app_web() {
  local variant="$1"
  local label="$2"
  local show_test_system_warning="false"

  if [[ "$TIER" == staging || "$variant" == demo ]]; then
    show_test_system_warning="true"
  fi

  echo "Building $label..."
  bun --no-env-file --config=/dev/null "$REPO_ROOT/packages/core/scripts/validateTransparencyManifestEnv.ts" "$TIER"
  (cd "$APP_WEB_DIR" && unset SENTRY_AUTH_TOKEN && \
    export BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING="$show_test_system_warning" && \
    export BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON="${BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON:-}" && \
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
# the header file sets the cache policy: the entry document, boot recovery
# script, web app manifest, and service worker revalidate on every load, while
# the hashed chunks, icon catalog, page core, and engine are immutable. Staging also sends noindex
# with every response. The build's tier tags must match the tier being
# published: a robots tag and no canonical URL on staging, and the reverse on
# production.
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
/boot-recovery.js
  Cache-Control: no-cache
/manifest.webmanifest
  Content-Type: application/manifest+json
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

count_nonempty_lines() {
  local text="$1"
  local count=0 line
  while IFS= read -r line; do
    if [[ -n "$line" ]]; then
      count=$((count + 1))
    fi
  done <<<"$text"
  printf '%s\n' "$count"
}

is_html_document() {
  local file="$1"
  local prefix
  prefix="$(head -c 256 "$file" | tr -d '\0' | tr '\r\n\t' '   ')"
  grep -qiE '^[[:space:]]*(<!doctype|<html)' <<<"$prefix"
}

validate_downloaded_asset() {
  local name="$1"
  local file="$2"
  [[ -s "$file" ]] || return 1
  case "$name" in
    *.wasm)
      [[ "$(head -c 4 "$file" | od -An -tx1 | tr -d ' \n')" == 0061736d ]]
      ;;
    *.js | *.css | *.json)
      ! is_html_document "$file"
      ;;
    *)
      return 0
      ;;
  esac
}

list_new_versioned_assets() {
  local assets_dir="$1"
  local engine_files='engine-worker\.js|sqlite3\.wasm|tearleads_engine_wasm\.wasm'
  local pdfjs_exts='bcmap|css|html|ico|js|json|png|pfb|svg|ttf|wasm|woff|woff2'
  local path
  while IFS= read -r path; do
    printf '%s\n' "${path#"$assets_dir"}"
  done < <(find "$assets_dir" -type f) \
    | grep -E "^/(chunk-[a-z0-9]+\.(js|css)|bundled-icons-[a-z0-9]+\.json|tearleads-core-[a-z0-9]+\.wasm|engine/[a-z0-9]+/($engine_files)|pdfjs/.+\.($pdfjs_exts))$" \
    | sort -u || true
}

# Fetch the live release's sw.js and entry document, retain every live
# versioned/hashed asset beside the new build's assets, and decide whether
# Step 1 (pre-warm) is safe and needed for this variant. A fresh tier or an
# inconsistent live snapshot warns and falls back to the single-step Step 2.
prepare_live_retention() {
  local variant="$1"
  local hostname="$2"
  local assets_dir="$APP_WEB_DIR/dist-$variant"
  local state_dir="$WORK_DIR/$variant"
  local live_sw="$state_dir/live-sw.js"
  local live_index="$state_dir/live-index.html"
  local engine_files='engine-worker\.js|sqlite3\.wasm|tearleads_engine_wasm\.wasm'
  local asset_pattern="\"/(chunk-[a-z0-9]+\.(js|css)|bundled-icons-[a-z0-9]+\.json|tearleads-core-[a-z0-9]+\.wasm|(engine/[a-z0-9]+/)?($engine_files)|pdfjs/[^\"]+)\""
  local can_prewarm=1
  local new_assets new_entries new_entry precache_block
  local live_entries live_entry live_css_chunks live_precache_urls
  local names name target kept probe_asset

  mkdir -p "$state_dir"

  # Record the new build's versioned assets before adding retained live files.
  new_assets="$(list_new_versioned_assets "$assets_dir")"
  new_entries="$(grep -E '^/chunk-[a-z0-9]+\.js$' <<<"$new_assets" || true)"
  new_entry=""
  if [[ "$(count_nonempty_lines "$new_entries")" -eq 1 ]]; then
    new_entry="$new_entries"
  fi

  if ! curl -fsS --max-time 30 -o "$live_sw" "https://$hostname/sw.js" || [[ ! -s "$live_sw" ]]; then
    echo "WARNING: Could not read live sw.js from $hostname; skipping pre-warm and asset retention." >&2
    return
  fi
  if is_html_document "$live_sw" || ! grep -qF 'PRECACHE_URLS' "$live_sw"; then
    echo "WARNING: Live sw.js from $hostname does not contain PRECACHE_URLS; skipping pre-warm and asset retention." >&2
    return
  fi
  precache_block="$(awk '/PRECACHE_URLS[[:space:]]*=/ { found=1 } found { print; if (/\]/) exit }' "$live_sw")"
  if [[ -z "$precache_block" ]]; then
    echo "WARNING: Live sw.js from $hostname has an unreadable PRECACHE_URLS list; skipping pre-warm and asset retention." >&2
    return
  fi

  if ! curl -fsS --max-time 30 -o "$live_index" "https://$hostname/" || [[ ! -s "$live_index" ]]; then
    echo "WARNING: Could not read live index HTML from $hostname; skipping pre-warm." >&2
    can_prewarm=0
  fi

  live_entry=""
  live_css_chunks=""
  if [[ "$can_prewarm" -eq 1 ]]; then
    live_entries="$(grep -oE '/chunk-[a-z0-9]+\.js' "$live_index" | sort -u || true)"
    if ! grep -qiF '<!doctype html>' "$live_index" ||
      [[ "$(count_nonempty_lines "$live_entries")" -ne 1 ]]; then
      echo "WARNING: Live index HTML from $hostname is missing <!doctype html> or a single entry script; skipping pre-warm." >&2
      can_prewarm=0
    else
      live_entry="$live_entries"
      if ! grep -qF "\"$live_entry\"" <<<"$precache_block"; then
        echo "WARNING: Live index HTML ($live_entry) and sw.js on $hostname are inconsistent; skipping pre-warm." >&2
        can_prewarm=0
      else
        live_css_chunks="$(grep -oE '/chunk-[a-z0-9]+\.css' "$live_index" | sort -u || true)"
      fi
    fi
  fi

  names="$(grep -oE "$asset_pattern" <<<"$precache_block" | tr -d '"' | sort -u || true)"
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    if [[ "$name" == *..* || "$name" == *\\* ]]; then
      echo "WARNING: Skipping unsafe asset path $name from $hostname; skipping pre-warm." >&2
      can_prewarm=0
      continue
    fi
    kept="$assets_dir$name"
    if [[ -e "$kept" ]]; then
      continue
    fi
    mkdir -p "$(dirname "$kept")"
    if ! curl -fsS --max-time 120 -o "$kept" "https://$hostname$name" ||
      ! validate_downloaded_asset "$name" "$kept"; then
      rm -f "$kept"
      echo "WARNING: Could not download $name from $hostname; not keeping it." >&2
      can_prewarm=0
      continue
    fi
    echo "Keeping $name from the live release of $hostname."
  done <<<"$names"

  # Never serve live index.html and sw.js in Step 1 unless every URL live sw.js
  # precaches (including fixed-name files) and every CSS chunk in live HTML
  # exists in the staged directory.
  if [[ "$can_prewarm" -eq 1 ]]; then
    live_precache_urls="$(grep -oE '"/[^"]*"' <<<"$precache_block" | tr -d '"' | sort -u || true)"
    while IFS= read -r name; do
      [[ -n "$name" ]] || continue
      if [[ "$name" == *..* || "$name" == *\\* ]]; then
        echo "WARNING: Unsafe live precache path $name from $hostname; skipping pre-warm." >&2
        can_prewarm=0
        break
      fi
      if [[ "$name" == "/" ]]; then
        target="$assets_dir/index.html"
      else
        target="$assets_dir$name"
      fi
      if [[ ! -s "$target" ]]; then
        echo "WARNING: Live precache asset $name from $hostname is missing from staged assets; skipping pre-warm." >&2
        can_prewarm=0
        break
      fi
    done <<<"$live_precache_urls"
  fi
  if [[ "$can_prewarm" -eq 1 ]]; then
    while IFS= read -r name; do
      [[ -n "$name" ]] || continue
      if [[ ! -s "$assets_dir$name" ]]; then
        echo "WARNING: Live stylesheet $name from $hostname is missing from staged assets; skipping pre-warm." >&2
        can_prewarm=0
        break
      fi
    done <<<"$live_css_chunks"
  fi

  if [[ "$can_prewarm" -eq 1 ]]; then
    probe_asset=""
    if [[ -n "$new_entry" ]] && ! grep -qF "\"$new_entry\"" <<<"$precache_block"; then
      probe_asset="$new_entry"
    else
      while IFS= read -r name; do
        [[ -n "$name" ]] || continue
        if ! grep -qF "\"$name\"" <<<"$precache_block"; then
          probe_asset="$name"
          break
        fi
      done <<<"$new_assets"
    fi
    if [[ -n "$probe_asset" ]]; then
      printf '%s\n' "$probe_asset" >"$state_dir/probe-asset"
    else
      echo "No new hashed assets for $hostname; skipping pre-warm."
    fi
  fi
}

publish_assets() {
  local variant="$1"
  local label="$2"

  echo "Publishing $label to Cloudflare..."
  (cd "$APP_WEB_DIR" && bun run "deploy:$variant" --env "$TIER")
}

begin_prewarm_variant() {
  local variant="$1"
  local label="$2"
  local assets_dir="$APP_WEB_DIR/dist-$variant"
  local state_dir="$WORK_DIR/$variant"

  [[ -s "$state_dir/probe-asset" ]] || return 0
  cp "$assets_dir/index.html" "$state_dir/new-index.html"
  cp "$assets_dir/sw.js" "$state_dir/new-sw.js"
  cp "$state_dir/live-index.html" "$assets_dir/index.html"
  cp "$state_dir/live-sw.js" "$assets_dir/sw.js"
  publish_assets "$variant" "$label (pre-warm)"
  touch "$state_dir/prewarmed"
}

wait_for_propagation() {
  local variant="$1"
  local hostname="$2"
  local state_dir="$WORK_DIR/$variant"
  local probe_asset timeout poll deadline status

  [[ -f "$state_dir/prewarmed" ]] || return 0
  probe_asset="$(<"$state_dir/probe-asset")"
  timeout="${APP_WEB_PROPAGATION_TIMEOUT_SECONDS:-60}"
  poll="${APP_WEB_PROPAGATION_POLL_SECONDS:-2}"
  deadline=$((SECONDS + timeout))

  echo "Waiting for $probe_asset to propagate on $hostname..."
  while true; do
    status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "https://$hostname$probe_asset" 2>/dev/null || true)"
    if [[ "$status" == "200" ]]; then
      echo "Verified $probe_asset on $hostname (HTTP 200)."
      return 0
    fi
    if (( SECONDS >= deadline )); then
      echo "ERROR: Timed out waiting for https://$hostname$probe_asset (last HTTP status: ${status:-none}); stopping before flipping index.html and sw.js." >&2
      return 1
    fi
    if (( poll > 0 )); then
      sleep "$poll"
    else
      sleep 0.05
    fi
  done
}

restore_new_shell() {
  local variant="$1"
  local assets_dir="$APP_WEB_DIR/dist-$variant"
  local state_dir="$WORK_DIR/$variant"

  [[ -f "$state_dir/prewarmed" ]] || return 0
  cp "$state_dir/new-index.html" "$assets_dir/index.html"
  cp "$state_dir/new-sw.js" "$assets_dir/sw.js"
}

build_app_web "app" "app-web"
stage_assets "app"
prepare_live_retention "app" "$APP_HOSTNAME"
build_app_web "demo" "app-demo"
stage_assets "demo"
prepare_live_retention "demo" "$DEMO_HOSTNAME"

# Step 1 (pre-warm): publish new hashed assets alongside retained live assets
# while keeping the live index.html and sw.js active, then verify propagation
# before flipping the entry shell.
begin_prewarm_variant "app" "app-web"
begin_prewarm_variant "demo" "app-demo"
if [[ -f "$WORK_DIR/app/prewarmed" || -f "$WORK_DIR/demo/prewarmed" ]]; then
  wait_for_propagation "app" "$APP_HOSTNAME"
  wait_for_propagation "demo" "$DEMO_HOSTNAME"
  settle_seconds="${APP_WEB_SETTLE_SECONDS:-5}"
  if (( settle_seconds > 0 )); then
    echo "Waiting ${settle_seconds}s for edge propagation to settle..."
    sleep "$settle_seconds"
  fi
  restore_new_shell "app"
  restore_new_shell "demo"
fi

# Step 2 (flip): publish the new index.html and sw.js with retained live assets.
publish_assets "app" "app-web"
publish_assets "demo" "app-demo"

echo "App-web and app-demo deployed ($TIER)."

purge_cloudflare_cache_for_hosts "$DOMAIN" "$APP_HOSTNAME" "$DEMO_HOSTNAME"
