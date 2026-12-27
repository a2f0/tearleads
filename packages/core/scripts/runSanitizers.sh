#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
MODE="${1:-all}"

SANITIZER_TOOLCHAIN="${SANITIZER_TOOLCHAIN:-nightly-2026-08-21}"
SANITIZER_TARGET_DIR="${SANITIZER_TARGET_DIR:-}"

if [ -n "$SANITIZER_TARGET_DIR" ]; then
  case "$SANITIZER_TARGET_DIR" in
    /*) ;;
    *) SANITIZER_TARGET_DIR="$PWD/$SANITIZER_TARGET_DIR" ;;
  esac
fi

cd "$PKG_ROOT"

usage() {
  echo "Usage: $0 [asan|tsan|jni|all]" >&2
  exit 2
}

if ! rustc +"$SANITIZER_TOOLCHAIN" --version >/dev/null 2>&1; then
  cat >&2 <<EOF
error: Rust toolchain ${SANITIZER_TOOLCHAIN} is not installed.
Install it with rust-src:
  rustup toolchain install ${SANITIZER_TOOLCHAIN} --profile minimal --component rust-src
EOF
  exit 1
fi

HOST_TARGET="$(rustc +"$SANITIZER_TOOLCHAIN" -vV | awk '/^host:/ { print $2 }')"
SYSROOT="$(rustc +"$SANITIZER_TOOLCHAIN" --print sysroot)"
RUST_LIB_DIR="$SYSROOT/lib/rustlib/$HOST_TARGET/lib"
OS_NAME="$(uname -s)"

# On macOS, invoking Xcode's toolchain clang directly requires SDKROOT so
# standard C headers (<stdio.h>, <stdlib.h>) resolve from the active SDK.
if [ "$OS_NAME" = "Darwin" ] && [ -z "${SDKROOT:-}" ] && command -v xcrun >/dev/null 2>&1; then
  SDKROOT="$(xcrun --show-sdk-path)"
  export SDKROOT
fi

resolve_clang() {
  if [ -n "${SANITIZER_CC:-}" ] && [ -x "$SANITIZER_CC" ]; then
    printf '%s\n' "$SANITIZER_CC"
    return 0
  fi
  if [ "$OS_NAME" = "Darwin" ]; then
    xcrun --find clang
    return 0
  fi
  if [ -x /usr/bin/clang ]; then
    printf '%s\n' /usr/bin/clang
    return 0
  fi
  local dir candidate
  IFS=':' read -r -a path_dirs <<< "$PATH"
  for dir in "${path_dirs[@]}"; do
    case "$dir" in
      *leanprover*) continue ;;
    esac
    candidate="$dir/clang"
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  echo "error: could not locate a system clang compiler (set SANITIZER_CC)." >&2
  exit 1
}

resolve_java_home() {
  if [ -n "${JAVA_HOME:-}" ] && [ -f "$JAVA_HOME/include/jni.h" ]; then
    printf '%s\n' "$JAVA_HOME"
    return 0
  fi
  if command -v java >/dev/null 2>&1; then
    local java_bin java_dir
    java_bin="$(command -v java)"
    if command -v readlink >/dev/null 2>&1; then
      java_bin="$(readlink -f "$java_bin" 2>/dev/null || printf '%s' "$java_bin")"
    fi
    java_dir="$(dirname "$(dirname "$java_bin")")"
    if [ -f "$java_dir/include/jni.h" ]; then
      printf '%s\n' "$java_dir"
      return 0
    fi
  fi
  if [ "$OS_NAME" = "Darwin" ] && [ -x /usr/libexec/java_home ]; then
    local mac_java
    mac_java="$(/usr/libexec/java_home 2>/dev/null || true)"
    if [ -n "$mac_java" ] && [ -f "$mac_java/include/jni.h" ]; then
      printf '%s\n' "$mac_java"
      return 0
    fi
  fi
  echo "error: could not locate JDK headers (jni.h); set JAVA_HOME." >&2
  exit 1
}

CLANG_BIN="$(resolve_clang)"

SANITIZER_TMP_DIRS=()
cleanup_tmp_dirs() {
  if [ "${#SANITIZER_TMP_DIRS[@]}" -eq 0 ]; then
    return 0
  fi
  local dir
  for dir in "${SANITIZER_TMP_DIRS[@]}"; do
    if [ -n "$dir" ] && [ -d "$dir" ]; then
      rm -rf "$dir"
    fi
  done
}
trap cleanup_tmp_dirs EXIT

# Run a cargo test command and fail if the filter matches zero passing tests.
run_checked_cargo_test() {
  local output status
  set +e
  output="$("$@" 2>&1)"
  status=$?
  set -e
  printf '%s\n' "$output"
  if [ "$status" -ne 0 ]; then
    return "$status"
  fi
  if ! grep -Eq 'test result: ok\. [1-9][0-9]* passed;' <<< "$output"; then
    echo "error: cargo test filter matched zero passing tests: $*" >&2
    return 1
  fi
}

# Check whether clang's -fsanitize=address emits the same ASan ABI version check
# symbol exported by rustc's bundled ASan runtime. When they match (e.g. matching
# LLVM on Linux), C code in cargo builds gets both ASan and UBSan; otherwise C
# code gets UBSan while rustc's ASan runtime still intercepts allocations/memory.
clang_matches_rustc_asan() {
  local probe_dir probe_c probe_o c_sym rust_asan_lib
  probe_dir="$(mktemp -d "${TMPDIR:-/tmp}/tearleads-asan-probe.XXXXXX")"
  SANITIZER_TMP_DIRS+=("$probe_dir")
  probe_c="$probe_dir/probe.c"
  probe_o="$probe_dir/probe.o"
  printf 'int probe(int x) { return x + 1; }\n' > "$probe_c"
  if ! "$CLANG_BIN" -fsanitize=address -c "$probe_c" -o "$probe_o" >/dev/null 2>&1; then
    return 1
  fi
  c_sym="$(nm -u "$probe_o" 2>/dev/null | awk '/asan_version_mismatch_check/ { print $NF; exit }' || true)"
  if [ -z "$c_sym" ]; then
    return 0
  fi
  for rust_asan_lib in "$RUST_LIB_DIR"/librustc-*_rt.asan.*; do
    if [ -f "$rust_asan_lib" ] && grep -Fq "$c_sym" < <(nm "$rust_asan_lib" 2>/dev/null); then
      return 0
    fi
  done
  return 1
}

run_asan() {
  local target_dir="${SANITIZER_TARGET_DIR:-$PKG_ROOT/target/san-asan}"
  local c_san_flags="-fsanitize=undefined -fno-omit-frame-pointer -fno-sanitize-recover=all"
  if clang_matches_rustc_asan; then
    c_san_flags="-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all"
  fi
  echo "=== ASan + UBSan (${SANITIZER_TOOLCHAIN}, ${HOST_TARGET}, CC=${CLANG_BIN}, C=${c_san_flags}) ==="
  local strict_asan_opts="halt_on_error=1:abort_on_error=1"
  if [ "$OS_NAME" = "Darwin" ]; then
    strict_asan_opts="${strict_asan_opts}:detect_leaks=0"
  else
    strict_asan_opts="${strict_asan_opts}:detect_leaks=1"
  fi
  # `tearleads-native`'s `sync::` tests spawn detached mock HTTP/WS server
  # threads (`sync/mock_server.rs`, `sync/tests.rs`) that outlive individual
  # test functions until process exit, so LSan is disabled on the full
  # `tearleads-native --lib` run while `buffer::tests` runs with LSan enabled
  # on Linux (and Miri also enforces leak freedom on the pure-Rust ABI suites).
  local native_full_asan_opts="halt_on_error=1:abort_on_error=1:detect_leaks=0"

  CC="$CLANG_BIN" \
  CFLAGS="$c_san_flags" \
  ASAN_OPTIONS="$strict_asan_opts" \
  UBSAN_OPTIONS="print_stacktrace=1:halt_on_error=1" \
  RUSTFLAGS="-Zsanitizer=address -Clinker=$CLANG_BIN" \
    run_checked_cargo_test cargo +"$SANITIZER_TOOLCHAIN" test \
      --manifest-path "$PKG_ROOT/Cargo.toml" \
      --target "$HOST_TARGET" \
      --target-dir "$target_dir" \
      -p tearleads-sqlite

  CC="$CLANG_BIN" \
  CFLAGS="$c_san_flags" \
  ASAN_OPTIONS="$strict_asan_opts" \
  UBSAN_OPTIONS="print_stacktrace=1:halt_on_error=1" \
  RUSTFLAGS="-Zsanitizer=address -Clinker=$CLANG_BIN" \
    run_checked_cargo_test cargo +"$SANITIZER_TOOLCHAIN" test \
      --manifest-path "$PKG_ROOT/Cargo.toml" \
      --target "$HOST_TARGET" \
      --target-dir "$target_dir" \
      -p tearleads-native --lib buffer::tests

  CC="$CLANG_BIN" \
  CFLAGS="$c_san_flags" \
  ASAN_OPTIONS="$native_full_asan_opts" \
  UBSAN_OPTIONS="print_stacktrace=1:halt_on_error=1" \
  RUSTFLAGS="-Zsanitizer=address -Clinker=$CLANG_BIN" \
    run_checked_cargo_test cargo +"$SANITIZER_TOOLCHAIN" test \
      --manifest-path "$PKG_ROOT/Cargo.toml" \
      --target "$HOST_TARGET" \
      --target-dir "$target_dir" \
      -p tearleads-native --lib
}

run_jni() {
  local java_home jni_os target_dir work_dir bin_path lib_dir lib_ext
  local cargo_cflags="" cargo_rustflags=""
  local -a extra_link_flags=()
  java_home="$(resolve_java_home)"
  case "$OS_NAME" in
    Darwin)
      jni_os="darwin"
      lib_ext="dylib"
      ;;
    Linux)
      jni_os="linux"
      lib_ext="so"
      ;;
    *)
      echo "error: unsupported OS for host JNI C harness: $OS_NAME" >&2
      exit 1
      ;;
  esac

  echo "=== Host JNI C harness under ASan + UBSan (tearleads_jni.c) ==="
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/tearleads-jni-san.XXXXXX")"
  SANITIZER_TMP_DIRS+=("$work_dir")
  bin_path="$work_dir/tearleads_jni_test"

  if clang_matches_rustc_asan; then
    target_dir="${SANITIZER_TARGET_DIR:-$PKG_ROOT/target/san-asan}"
    cargo_cflags="-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all"
    cargo_rustflags="-Zsanitizer=address -Clinker=$CLANG_BIN"
    extra_link_flags=("-Wl,-rpath,$RUST_LIB_DIR")
  else
    target_dir="${SANITIZER_JNI_TARGET_DIR:-${SANITIZER_TARGET_DIR:+${SANITIZER_TARGET_DIR}-jni}}"
    target_dir="${target_dir:-$PKG_ROOT/target/san-jni}"
  fi
  lib_dir="$target_dir/$HOST_TARGET/debug"

  CC="$CLANG_BIN" \
  CFLAGS="$cargo_cflags" \
  RUSTFLAGS="$cargo_rustflags" \
    cargo +"$SANITIZER_TOOLCHAIN" build \
      --manifest-path "$PKG_ROOT/Cargo.toml" \
      --target "$HOST_TARGET" \
      --target-dir "$target_dir" \
      -p tearleads-native

  "$CLANG_BIN" -std=c11 -Wall -Wextra -Werror \
    -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all \
    -I"$java_home/include" \
    -I"$java_home/include/$jni_os" \
    -I"$PKG_ROOT/include" \
    "$PKG_ROOT/mobile/android/tearleads_jni.c" \
    "$PKG_ROOT/mobile/android/tearleads_jni_test.c" \
    -L"$lib_dir" -ltearleads_native \
    -Wl,-rpath,"$lib_dir" \
    "${extra_link_flags[@]+"${extra_link_flags[@]}"}" \
    -o "$bin_path"

  if [ ! -f "$lib_dir/libtearleads_native.$lib_ext" ]; then
    echo "error: expected built library at $lib_dir/libtearleads_native.$lib_ext" >&2
    exit 1
  fi

  local jni_asan_opts="halt_on_error=1:abort_on_error=1"
  if [ "$OS_NAME" = "Darwin" ]; then
    jni_asan_opts="${jni_asan_opts}:detect_leaks=0"
  else
    jni_asan_opts="${jni_asan_opts}:detect_leaks=1"
  fi
  ASAN_OPTIONS="$jni_asan_opts" \
  UBSAN_OPTIONS="print_stacktrace=1:halt_on_error=1" \
    "$bin_path"
}

run_tsan() {
  local target_dir="${SANITIZER_TARGET_DIR:-$PKG_ROOT/target/san-tsan}"
  local c_tsan_flags="-fsanitize=thread -fno-omit-frame-pointer"
  echo "=== TSan (${SANITIZER_TOOLCHAIN}, ${HOST_TARGET}, CC=${CLANG_BIN}, C=${c_tsan_flags}) ==="

  CC="$CLANG_BIN" \
  CFLAGS="$c_tsan_flags" \
  TSAN_OPTIONS="halt_on_error=1" \
  RUSTFLAGS="-Zsanitizer=thread -Clinker=$CLANG_BIN" \
    run_checked_cargo_test cargo +"$SANITIZER_TOOLCHAIN" test \
      -Zbuild-std=std,panic_unwind \
      --manifest-path "$PKG_ROOT/Cargo.toml" \
      --target "$HOST_TARGET" \
      --target-dir "$target_dir" \
      -p tearleads-sqlite --lib thread_tests

  CC="$CLANG_BIN" \
  CFLAGS="$c_tsan_flags" \
  TSAN_OPTIONS="halt_on_error=1" \
  RUSTFLAGS="-Zsanitizer=thread -Clinker=$CLANG_BIN" \
    run_checked_cargo_test cargo +"$SANITIZER_TOOLCHAIN" test \
      -Zbuild-std=std,panic_unwind \
      --manifest-path "$PKG_ROOT/Cargo.toml" \
      --target "$HOST_TARGET" \
      --target-dir "$target_dir" \
      -p tearleads-native --lib sync::
}

case "$MODE" in
  asan) run_asan ;;
  jni) run_jni ;;
  tsan) run_tsan ;;
  all)
    run_asan
    run_jni
    run_tsan
    ;;
  *) usage ;;
esac

echo "Sanitizer checks (${MODE}) passed."
