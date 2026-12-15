#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
TARGET="${1:-}"
OUT_DIR_ARG="${2:-}"
CARGO_FEATURE_ARGS=()
if [ -n "${TEARLEADS_CORE_OSS:-}" ]; then
  CARGO_FEATURE_ARGS=(--no-default-features)
fi

usage() {
  echo "Usage: $0 <ios|android> [output-dir]" >&2
  exit 2
}

build_ios() {
  if [ "$(uname -s)" != "Darwin" ]; then
    echo "error: iOS XCFramework builds require macOS with Xcode." >&2
    exit 1
  fi
  cd "$PKG_ROOT"
  local target_dir="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
  local out_dir="${OUT_DIR_ARG:-$PKG_ROOT/pkg/mobile}"
  local header_dir="$PKG_ROOT/include"

  # cc-rs runs a bare `clang` for these targets, and an earlier PATH entry can
  # shadow Xcode's: the Lean toolchain in .mise.toml ships a clang without its
  # built-in headers (stdarg.h), which fails the SQLite3MultipleCiphers build.
  local device_cc simulator_cc
  device_cc="$(xcrun --sdk iphoneos --find clang)"
  simulator_cc="$(xcrun --sdk iphonesimulator --find clang)"
  export CC_aarch64_apple_ios="$device_cc"
  export CC_aarch64_apple_ios_sim="$simulator_cc"
  # Build for the oldest iOS the Capacitor App target links this library into
  # (its IPHONEOS_DEPLOYMENT_TARGET); the release lane passes that value. Left
  # unset, cc-rs compiles the SQLite C sources for the SDK's own iOS version,
  # which the App's linker reports as newer than the app supports.
  export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}"

  cargo rustc --locked --profile release-native -p tearleads-native "${CARGO_FEATURE_ARGS[@]+"${CARGO_FEATURE_ARGS[@]}"}" --target aarch64-apple-ios --crate-type staticlib
  cargo rustc --locked --profile release-native -p tearleads-native "${CARGO_FEATURE_ARGS[@]+"${CARGO_FEATURE_ARGS[@]}"}" --target aarch64-apple-ios-sim --crate-type staticlib

  rm -rf "$out_dir/TearleadsNative.xcframework"
  mkdir -p "$out_dir"
  xcodebuild -create-xcframework \
    -library "$target_dir/aarch64-apple-ios/release-native/libtearleads_native.a" \
    -headers "$header_dir" \
    -library "$target_dir/aarch64-apple-ios-sim/release-native/libtearleads_native.a" \
    -headers "$header_dir" \
    -output "$out_dir/TearleadsNative.xcframework"

  echo "Built iOS XCFramework -> $out_dir/TearleadsNative.xcframework"
}

resolve_android_ndk_clang() {
  local ndk_root="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
  local compiler_prefix="$1"
  if [ -z "$ndk_root" ] || [ ! -d "$ndk_root" ]; then
    echo "error: ANDROID_NDK_HOME (or ANDROID_NDK_ROOT) must point to the Android NDK." >&2
    exit 1
  fi
  local host_tag
  case "$(uname -s)" in
    Darwin) host_tag="darwin-x86_64" ;;
    Linux) host_tag="linux-x86_64" ;;
    *)
      echo "error: Unsupported host OS for Android NDK clang: $(uname -s)" >&2
      exit 1
      ;;
  esac
  local clang_bin="$ndk_root/toolchains/llvm/prebuilt/$host_tag/bin/${compiler_prefix}31-clang"
  if [ ! -x "$clang_bin" ]; then
    echo "error: Could not locate NDK clang at $clang_bin" >&2
    exit 1
  fi
  printf '%s\n' "$clang_bin"
}

build_android() {
  if ! command -v cargo-ndk >/dev/null 2>&1; then
    echo "error: Android native builds require cargo-ndk (run \`mise install\` from the repo root) and the Android NDK." >&2
    exit 1
  fi
  cd "$PKG_ROOT"
  local jni_libs="${OUT_DIR_ARG:-$PKG_ROOT/pkg/mobile/android/jniLibs}"
  local target_dir="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
  cargo ndk -t arm64-v8a -t x86_64 build --locked --profile release-native -p tearleads-native "${CARGO_FEATURE_ARGS[@]+"${CARGO_FEATURE_ARGS[@]}"}"

  local abi triple clang_bin
  for pair in "arm64-v8a:aarch64-linux-android" "x86_64:x86_64-linux-android"; do
    abi="${pair%%:*}"
    triple="${pair#*:}"
    # Package only the library the app loads. Cargo also builds a shared
    # library for each cdylib dependency (tearleads-engine-wasm), and
    # `cargo ndk -o` copied those into jniLibs too.
    rm -rf "${jni_libs:?}/$abi"
    mkdir -p "$jni_libs/$abi"
    cp "$target_dir/$triple/release-native/libtearleads_native.so" "$jni_libs/$abi/"
    clang_bin="$(resolve_android_ndk_clang "$triple")"
    # Google Play requires 64-bit libraries of apps targeting Android 15 or
    # later to align their segments to 16 KB pages.
    "$clang_bin" -shared -fPIC -O2 \
      -I"$PKG_ROOT/include" \
      "$PKG_ROOT/mobile/android/tearleads_jni.c" \
      -L"$jni_libs/$abi" -ltearleads_native \
      -Wl,-soname,libtearleads_native_jni.so \
      -Wl,-z,max-page-size=16384 \
      -o "$jni_libs/$abi/libtearleads_native_jni.so"
  done

  echo "Built Android libtearleads_native.so + libtearleads_native_jni.so -> $jni_libs"
}

case "$TARGET" in
  ios) build_ios ;;
  android) build_android ;;
  *) usage ;;
esac
