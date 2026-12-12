# shellcheck shell=sh
# Shared implementation for native store build/upload wrappers. Source this file
# and call native_release_main with platform, action, and tier.

native_release_default_api() {
  case "$1" in
    production) printf '%s\n' "https://api.tearleads.com" ;;
    staging) printf '%s\n' "https://api-staging.tearleads.com" ;;
    *) return 1 ;;
  esac
}

native_release_usage() {
  native_platform="$1"
  native_action="$2"
  native_tier="$3"
  native_default_api="$(native_release_default_api "$native_tier")"
  native_action_description="Build"
  [ "$native_action" != upload ] || native_action_description="Build and upload"

  cat <<EOF
Usage: $(basename "$0") [fastlane-options...]

${native_action_description} the ${native_tier} ${native_platform} store release.

The native app identifier is selected by NATIVE_RELEASE_TIER:
  production  com.tearleads.app
  staging     com.tearleads.staging.app

Environment:
  VITE_API_BASE_URL  API URL inlined into the Capacitor bundle.
                     Defaults to ${native_default_api}.

Fastlane loads the tier's secrets folder (.secrets/prod or .secrets/staging, or
NATIVE_RELEASE_SECRETS_DIR): shared.env, then app.env, importing only store
credentials, signing passwords, and the tier's allowlisted Vite client
settings. Explicitly exported environment variables take precedence. Without
NATIVE_RELEASE_SECRETS_DIR, a clone with no .secrets is first linked to the
shared matrix-secrets/tearleads folder when one exists.

Before Fastlane starts, the wrapper installs the locked dependencies and builds
the @tearleads/core WASM bundle, so a checkout pulled since its last install
builds what it holds. It also adds the platform's missing Rust targets and, for
Android, installs the .mise.toml cargo-ndk pin when none is on PATH. Fastlane's
release lane then builds and verifies the
platform's mobile native Rust library (TearleadsNative.xcframework for iOS;
arm64-v8a and x86_64 jniLibs for Android).

When the platform/tier Sentry DSN is configured, the build uploads JavaScript
source maps before native packaging. Maps and the private SENTRY_AUTH_TOKEN are
excluded from the app. An upload failure stops the build/upload wrapper.

NATIVE_RELEASE_PRODUCTION_VITE_REVENUECAT_ANDROID_API_KEY and
NATIVE_RELEASE_PRODUCTION_VITE_REVENUECAT_IOS_API_KEY may provide an independent
production-key comparison baseline for env-only CI or key rotation.
EOF

  if [ "$native_action" = upload ]; then
    cat <<'EOF'

Upload wrappers default to the next value in the selected app's store. Pass
build_number:<number> to select an explicit build number.
EOF
  else
    cat <<'EOF'

Build wrappers default to the larger of today's merged PR number and the store's
next value. Pass build_number:<number> to select an explicit build number.
EOF
  fi

  if [ "$native_platform" = android ]; then
    cat <<'EOF'

Android options:
  next_google_play:true       Use the latest Play version code plus one.
  track:<track>               Upload track; defaults to internal.
  release_status:<status>     Upload release status; defaults to completed.
  validate_only:true          Validate the upload without publishing.

GOOGLE_PLAY_JSON_KEY_FILE (or SUPPLY_JSON_KEY) can override the default
.secrets/<tier>/google-play-service-account-admin.json key path.

Android release builds invoke \`packages/core\` \`build:mobile:android\` with the
NDK pinned in android/variables.gradle (installed through the Android SDK's
sdkmanager when missing) and verify the resulting AAB bundles
libtearleads_native.so and libtearleads_native_jni.so for arm64-v8a and x86_64,
aligned to 16 KB pages, with the R8 mapping and native debug symbols.
EOF
  else
    cat <<'EOF'

iOS options:
  next_testflight:true        Use the latest TestFlight build number plus one.
  changelog:<text>            Set the TestFlight What to Test notes.
  distribute_external:true    Distribute to external testers.
  groups:<name,name>          Select external TestFlight groups.
  skip_submission:true        Upload without submitting for review.

iOS builds import Match signing assets into an isolated per-run keychain with a
random password, then delete it after the archive. iOS releases build
TearleadsNative.xcframework via \`packages/core\` \`build:mobile:ios\`, link it
without dead-stripping tearleads_native_* symbols, verify the exported IPA
contains those symbols, and render icons and splash images from assets/brand
with the pinned agent-tool, which needs Bun.

App Store Connect authentication uses APP_STORE_CONNECT_KEY_ID,
APP_STORE_CONNECT_ISSUER_ID, and TEAM_ID. The private key defaults to
.secrets/<tier>/AuthKey_<key-id>.p8.
EOF
  fi
}

# A pull can add a workspace dependency or change the gitignored @tearleads/core
# WASM bundle the web build loads; bring both up to date before Fastlane starts.
native_release_prepare_workspace() {
  sh "$native_script_dir/../lib/prepareWorkspace.sh"
}

native_release_ensure_android_wrapper() {
  # shellcheck source=scripts/lib/gradleWrapper.sh
  . "$native_script_dir/../lib/gradleWrapper.sh"
  ensure_gradle_wrapper_jar android
}

# The release lane builds packages/core's mobile native library, which needs
# the platform's Rust targets and, for Android, cargo-ndk.
native_release_ensure_mobile_rust_toolchain() {
  # shellcheck source=scripts/lib/mobileRustToolchain.sh
  . "$native_script_dir/../lib/mobileRustToolchain.sh"
  ensure_mobile_rust_toolchain "$1"
}

# A fresh clone has no .secrets yet; link it to the shared store before Fastlane
# and the native web build look for the tier's folder. NATIVE_RELEASE_SECRETS_DIR
# names another folder, so a link would go unread.
native_release_link_secrets() {
  if [ -n "$(printf '%s' "${NATIVE_RELEASE_SECRETS_DIR:-}" | tr -d '[:space:]')" ]; then
    return 0
  fi
  # shellcheck source=scripts/lib/secretsStore.sh
  . "$native_script_dir/../lib/secretsStore.sh"
  secrets_store_link "$(CDPATH='' cd -- "$native_script_dir/../.." && pwd -P)"
}

native_release_url_host() {
  native_url_value="${1#*://}"
  native_url_authority="${native_url_value%%[/?#]*}"
  native_url_authority="${native_url_authority##*@}"
  native_url_host="${native_url_authority%%:*}"
  printf '%s\n' "$native_url_host" | tr '[:upper:]' '[:lower:]'
}

native_release_require_tier_host() {
  native_url_guard_name="$1"
  native_url_guard_tier="$2"
  native_url_guard_value="$3"
  if [ -z "$native_url_guard_value" ]; then
    return 0
  fi

  native_url_guard_scheme="${native_url_guard_value%%:*}"
  native_url_guard_scheme="$(printf '%s\n' "$native_url_guard_scheme" | tr '[:upper:]' '[:lower:]')"
  case "$native_url_guard_name:$native_url_guard_scheme" in
    VITE_API_BASE_URL:https | VITE_WS_URL:wss) ;;
    *)
      echo "Error: $native_url_guard_name must use a secure release scheme." >&2
      return 1
      ;;
  esac

  native_url_guard_host="$(native_release_url_host "$native_url_guard_value")"
  native_url_guard_expected_url="$(native_release_default_api "$native_url_guard_tier")"
  native_url_guard_expected_host="$(native_release_url_host "$native_url_guard_expected_url")"
  case "$native_url_guard_name:$native_url_guard_host" in
    VITE_API_BASE_URL:"$native_url_guard_expected_host" | \
      VITE_WS_URL:"$native_url_guard_expected_host") return 0 ;;
  esac

  echo "Error: $native_url_guard_name=$native_url_guard_value uses host $native_url_guard_host." >&2
  if [ "$native_url_guard_name" = VITE_API_BASE_URL ]; then
    echo "A $native_url_guard_tier release API must use $native_url_guard_expected_host." >&2
  else
    echo "A $native_url_guard_tier release WebSocket must use $native_url_guard_expected_host." >&2
  fi
  return 1
}

native_release_guard_environment() {
  native_platform="$1"
  native_tier="$2"
  native_default_api="$(native_release_default_api "$native_tier")"

  export VITE_API_BASE_URL="${VITE_API_BASE_URL:-$native_default_api}"
  reject_dev_only_url VITE_API_BASE_URL "$VITE_API_BASE_URL"
  native_release_require_tier_host VITE_API_BASE_URL "$native_tier" "$VITE_API_BASE_URL"
  reject_dev_only_url VITE_WS_URL "${VITE_WS_URL:-}"
  native_release_require_tier_host VITE_WS_URL "$native_tier" "${VITE_WS_URL:-}"

  if [ "$native_platform" = android ]; then
    reject_invalid_revenuecat_store_key \
      VITE_REVENUECAT_ANDROID_API_KEY "${VITE_REVENUECAT_ANDROID_API_KEY:-}" goog_
  else
    reject_invalid_revenuecat_store_key \
      VITE_REVENUECAT_IOS_API_KEY "${VITE_REVENUECAT_IOS_API_KEY:-}" appl_
  fi
}

native_release_build_number_chosen() {
  native_platform="$1"
  shift

  if [ "$native_platform" = android ]; then
    if [ -n "${ANDROID_BUILD_NUMBER:-}" ] \
      || [ -n "${ANDROID_VERSION_CODE:-}" ] \
      || [ -n "${ANDROID_RELEASE_NEXT_GOOGLE_PLAY:-}" ] \
      || [ -n "${ANDROID_RELEASE_MERGED_PR_NUMBER:-}" ] \
      || [ -n "${ANDROID_RELEASE_PR_NUMBER:-}" ] \
      || [ -n "${ANDROID_RELEASE_MERGED_DATE:-}" ]; then
      return 0
    fi
  else
    if [ -n "${IOS_BUILD_NUMBER:-}" ] \
      || [ -n "${APPLE_BUILD_NUMBER:-}" ] \
      || [ -n "${IOS_RELEASE_NEXT_TESTFLIGHT:-}" ] \
      || [ -n "${IOS_RELEASE_MERGED_PR_NUMBER:-}" ] \
      || [ -n "${IOS_RELEASE_PR_NUMBER:-}" ] \
      || [ -n "${IOS_RELEASE_MERGED_DATE:-}" ]; then
      return 0
    fi
  fi

  for native_arg in "$@"; do
    case "$native_platform:$native_arg" in
      android:build_number:* | android:next_google_play:* | android:merged_pr_number:* | android:merged_date:* | \
        ios:build_number:* | ios:next_testflight:* | ios:merged_pr_number:* | ios:merged_date:*)
        return 0
        ;;
    esac
  done

  return 1
}

native_release_bun_command() {
  native_platform="$1"
  native_action="$2"
  native_command_tier="$3"
  native_command_suffix=""
  if [ "$native_command_tier" = staging ]; then
    native_command_suffix=":staging"
  fi

  # Package scripts are named <platform>:<lane in kebab case>[:staging].
  case "$native_platform:$native_action" in
    android:build | android:upload | ios:build | ios:upload)
      printf '%s:%s-release%s\n' "$native_platform" "$native_action" "$native_command_suffix"
      ;;
    *)
      echo "Error: invalid native release target $native_platform:$native_action" >&2
      return 1
      ;;
  esac
}

native_release_run_upload() {
  native_platform="$1"
  native_command="$2"
  shift 2

  if ! native_release_build_number_chosen "$native_platform" "$@"; then
    if [ "$native_platform" = android ]; then
      set -- "$@" next_google_play:true
    else
      set -- "$@" next_testflight:true
    fi
  fi

  native_build_number_file="$(mktemp "${TMPDIR:-/tmp}/${native_platform}-build-number.XXXXXX")"
  trap 'rm -f "$native_build_number_file"' EXIT
  if [ "$native_platform" = android ]; then
    export ANDROID_RELEASE_BUILD_NUMBER_FILE="$native_build_number_file"
  else
    export IOS_RELEASE_BUILD_NUMBER_FILE="$native_build_number_file"
  fi

  bun run "$native_command" "$@"

  if [ -s "$native_build_number_file" ]; then
    echo "Build number: $(sed -n '1p' "$native_build_number_file")"
  else
    echo "Build number: unknown (Fastlane did not report one)"
  fi
}

native_release_main() {
  # These POSIX-shell globals are intentionally reused by the helpers below;
  # every call in one release invocation carries the same target tuple.
  native_platform="$1"
  native_action="$2"
  native_tier="$3"
  shift 3

  case "$native_platform:$native_action:$native_tier" in
    android:build:production | android:build:staging | android:upload:production | android:upload:staging | ios:build:production | ios:build:staging | ios:upload:production | ios:upload:staging) ;;
    *)
      echo "Error: invalid native release target $native_platform:$native_action:$native_tier" >&2
      return 1
      ;;
  esac

  case "${1:-}" in
    -h | --help)
      native_release_usage "$native_platform" "$native_action" "$native_tier"
      return 0
      ;;
  esac

  native_script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)"
  native_package_dir="$native_script_dir/../../packages/app-capacitor"
  cd "$native_package_dir" || return 1

  # shellcheck source=scripts/lib/releaseGuards.sh
  . "$native_script_dir/../lib/releaseGuards.sh"

  export NATIVE_RELEASE_TIER="$native_tier"
  native_release_link_secrets
  native_release_guard_environment "$native_platform" "$native_tier"
  native_release_prepare_workspace
  [ "$native_platform" != android ] || native_release_ensure_android_wrapper
  native_release_ensure_mobile_rust_toolchain "$native_platform"
  native_command="$(native_release_bun_command "$native_platform" "$native_action" "$native_tier")"
  echo "${native_action}ing ${native_tier} ${native_platform} release (NATIVE_RELEASE_TIER=${native_tier})"
  echo "VITE_API_BASE_URL=$VITE_API_BASE_URL"

  if [ "$native_action" = upload ]; then
    native_release_run_upload "$native_platform" "$native_command" "$@"
  else
    exec bun run "$native_command" "$@"
  fi
}
