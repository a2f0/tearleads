#!/bin/sh
# Generates the Apple ld response file consumed by the iOS App target's
# OTHER_LDFLAGS so TearleadsNative.xcframework is linked with -force_load and
# explicit -u dead-strip roots whenever built, while CI and local simulator
# builds without the Rust XCFramework still compile cleanly unless
# TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK=1 is set.
# Note: Xcode does not track the staticlib as an explicit link input, so clean
# the target (as `ios build_release` does) if an incremental local build does
# not relink after rebuilding TearleadsNative.xcframework.
set -eu

TMP_FILE=""
cleanup() {
  if [ -n "$TMP_FILE" ]; then
    rm -f "$TMP_FILE"
  fi
}
trap cleanup EXIT

SCRIPT_DIR="$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd -P)"
APP_ROOT="${SRCROOT:-$(CDPATH='' cd -P -- "$SCRIPT_DIR/.." && pwd -P)}"
DERIVED_DIR="${DERIVED_FILE_DIR:?DERIVED_FILE_DIR must be set}"
TARGET_PLATFORM="${PLATFORM_NAME:?PLATFORM_NAME must be set}"
XCFRAMEWORK_DIR="${TEARLEADS_NATIVE_XCFRAMEWORK:-$APP_ROOT/../../../core/pkg/mobile/TearleadsNative.xcframework}"
REQUIRE_XCFRAMEWORK="${TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK:-0}"
OUT_FILE="$DERIVED_DIR/tearleads-native.ldflags"

write_empty_ldflags() {
  mkdir -p "$DERIVED_DIR"
  if [ ! -f "$OUT_FILE" ] || [ -s "$OUT_FILE" ]; then
    : > "$OUT_FILE"
  fi
}

case "$TARGET_PLATFORM" in
  iphoneos)
    SLICE_REL="ios-arm64/libtearleads_native.a"
    ;;
  iphonesimulator)
    case " ${ARCHS:-} " in
      *" x86_64 "*)
        if [ "$REQUIRE_XCFRAMEWORK" = "1" ]; then
          echo "error: TearleadsNative.xcframework only provides arm64 simulator slices (ARCHS='$ARCHS')." >&2
          exit 1
        fi
        write_empty_ldflags
        exit 0
        ;;
    esac
    SLICE_REL="ios-arm64-simulator/libtearleads_native.a"
    ;;
  *)
    if [ "$REQUIRE_XCFRAMEWORK" = "1" ]; then
      echo "error: Unsupported iOS PLATFORM_NAME '$TARGET_PLATFORM' for TearleadsNative.xcframework." >&2
      exit 1
    fi
    write_empty_ldflags
    exit 0
    ;;
esac

LIB_PATH="$XCFRAMEWORK_DIR/$SLICE_REL"
if [ ! -f "$LIB_PATH" ]; then
  if [ "$REQUIRE_XCFRAMEWORK" = "1" ]; then
    echo "error: Missing TearleadsNative.xcframework slice: $LIB_PATH. Run 'bun run --cwd packages/core build:mobile:ios'." >&2
    exit 1
  fi
  write_empty_ldflags
  exit 0
fi

if [ ! -s "$LIB_PATH" ]; then
  echo "error: TearleadsNative.xcframework slice is empty: $LIB_PATH" >&2
  exit 1
fi

mkdir -p "$DERIVED_DIR"
ESCAPED_LIB_PATH="$(printf '%s' "$LIB_PATH" | sed 's/\\/\\\\/g; s/"/\\"/g')"
TMP_FILE="$DERIVED_DIR/tearleads-native.ldflags.tmp.$$"

cat > "$TMP_FILE" <<EOF
-force_load
"$ESCAPED_LIB_PATH"
-u
_tearleads_native_abi_version
-u
_tearleads_native_free
-u
_tearleads_native_engine_open_memory
-u
_tearleads_native_engine_open_persistent
-u
_tearleads_native_engine_proto_call
-u
_tearleads_native_engine_close
-u
_tearleads_native_engine_enable_native_sync
-u
_tearleads_native_engine_poll_events
-u
_tearleads_native_engine_run_background_sync
-u
_tearleads_native_engine_cancel_background_sync
EOF

if [ -f "$OUT_FILE" ] && cmp -s "$TMP_FILE" "$OUT_FILE" \
  && [ -z "$(find "$LIB_PATH" -newer "$OUT_FILE" -print 2>/dev/null)" ]; then
  rm -f "$TMP_FILE"
  TMP_FILE=""
else
  mv -f "$TMP_FILE" "$OUT_FILE"
  TMP_FILE=""
fi
