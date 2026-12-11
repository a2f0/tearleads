# shellcheck shell=sh
# Provisions what packages/core's build:mobile:<platform> needs beyond the
# repo's Rust pin, so a native release runs on a machine that has only built
# the desktop and WASM targets. Not executable on its own: source it.
#
#   . "$REPO_ROOT/scripts/lib/mobileRustToolchain.sh"
#   ensure_mobile_rust_toolchain android
#
# POSIX sh throughout: callers run under /bin/sh.

# Adds the platform's Rust targets that the active toolchain lacks. A Rust pin
# bump installs a toolchain without them, so this runs on every release.
# Android also needs cargo-ndk: the one on PATH, else the .mise.toml pin,
# installed on first use and put on PATH for the Fastlane lane started next.
ensure_mobile_rust_toolchain() {
  mobile_rust_platform="${1:-}"
  case "$mobile_rust_platform" in
    android) set -- aarch64-linux-android x86_64-linux-android ;;
    ios) set -- aarch64-apple-ios aarch64-apple-ios-sim ;;
    *)
      echo "Error: unknown mobile platform: $mobile_rust_platform" >&2
      return 1
      ;;
  esac

  if ! command -v rustup > /dev/null 2>&1; then
    echo "Error: rustup is unavailable. Run \`mise install\` from the repo root." >&2
    return 1
  fi
  mobile_rust_installed="$(rustup target list --installed)" || return 1
  # Keep only the missing targets in "$@"; the loop list was expanded already.
  for mobile_rust_target in "$@"; do
    shift
    printf '%s\n' "$mobile_rust_installed" | grep -Fqx "$mobile_rust_target" \
      || set -- "$@" "$mobile_rust_target"
  done
  if [ "$#" -gt 0 ]; then
    echo "Adding Rust targets: $*"
    rustup target add "$@" || return 1
  fi

  if [ "$mobile_rust_platform" != android ] || command -v cargo-ndk > /dev/null 2>&1; then
    return 0
  fi
  if ! command -v mise > /dev/null 2>&1; then
    echo "Error: cargo-ndk is unavailable. Run \`mise install\` from the repo root." >&2
    return 1
  fi
  echo "Installing cargo-ndk from .mise.toml..."
  mise install cargo:cargo-ndk || return 1
  mobile_rust_ndk_dir="$(mise where cargo:cargo-ndk)" || return 1
  PATH="$mobile_rust_ndk_dir/bin:$PATH"
  export PATH
  if ! command -v cargo-ndk > /dev/null 2>&1; then
    echo "Error: mise installed cargo-ndk, but $mobile_rust_ndk_dir/bin lacks it." >&2
    return 1
  fi
}
