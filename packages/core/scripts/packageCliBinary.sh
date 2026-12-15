#!/usr/bin/env bash

set -euo pipefail

CALLER_PWD="$(pwd -P)"
PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"

OUT_DIR="${CLI_DIST_DIR:-}"
TARGET_LABEL=""
VERSION_TAG=""
REQUIRE_VERSION_MATCH=0

usage() {
  cat <<'EOF'
Usage: packageCliBinary.sh [--out-dir <dir>] [--target-label <label>] [--version-tag <tag>] [--require-version-match]

Builds `tearleads-cli` with `--locked --profile release-native`, runs `--version`
and `--help` smoke tests, packages a `.tar.gz` (macOS/Linux) or `.zip` (Windows)
archive, and emits + verifies `SHA256SUMS.txt`.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out-dir)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --out-dir requires a non-empty directory path" >&2
        exit 2
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --target-label)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --target-label requires a non-empty value" >&2
        exit 2
      fi
      TARGET_LABEL="$2"
      shift 2
      ;;
    --version-tag)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --version-tag requires a non-empty value" >&2
        exit 2
      fi
      VERSION_TAG="$2"
      shift 2
      ;;
    --require-version-match)
      REQUIRE_VERSION_MATCH=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$OUT_DIR" ]; then
  OUT_DIR="$PKG_ROOT/target/cli-dist"
else
  case "$OUT_DIR" in
    /* | [A-Za-z]:/* | [A-Za-z]:\\*)
      ;;
    *)
      OUT_DIR="$CALLER_PWD/$OUT_DIR"
      ;;
  esac
fi

uname_s="$(uname -s)"
uname_m="$(uname -m)"
IS_WINDOWS=0
ARCHIVE_EXT="tar.gz"
BIN_NAME="tearleads"

case "$uname_s" in
  Darwin)
    case "$uname_m" in
      arm64 | aarch64)
        DETECTED_TARGET="macos-arm64"
        ;;
      x86_64)
        DETECTED_TARGET="macos-x64"
        ;;
      *)
        echo "error: unsupported macOS architecture: $uname_m" >&2
        exit 1
        ;;
    esac
    ;;
  Linux)
    case "$uname_m" in
      x86_64 | amd64)
        DETECTED_TARGET="linux-x64"
        ;;
      aarch64 | arm64)
        DETECTED_TARGET="linux-arm64"
        ;;
      *)
        echo "error: unsupported Linux architecture: $uname_m" >&2
        exit 1
        ;;
    esac
    ;;
  MINGW* | MSYS* | CYGWIN*)
    IS_WINDOWS=1
    ARCHIVE_EXT="zip"
    BIN_NAME="tearleads.exe"
    case "$uname_m" in
      x86_64 | amd64)
        DETECTED_TARGET="windows-x64"
        ;;
      aarch64 | arm64)
        DETECTED_TARGET="windows-arm64"
        ;;
      *)
        echo "error: unsupported Windows architecture: $uname_m" >&2
        exit 1
        ;;
    esac
    # Statically link the MSVC CRT so standalone tearleads.exe runs on clean
    # Windows installs without requiring vcruntime140.dll.
    case " ${RUSTFLAGS:-} " in
      *"target-feature=+crt-static"*)
        ;;
      *)
        export RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }-C target-feature=+crt-static"
        ;;
    esac
    ;;
  *)
    echo "error: unsupported OS for tearleads-cli packaging: $uname_s" >&2
    exit 1
    ;;
esac

if [ -z "$TARGET_LABEL" ]; then
  TARGET_LABEL="$DETECTED_TARGET"
fi

case "$TARGET_LABEL" in
  *[!A-Za-z0-9._-]*)
    echo "error: invalid --target-label '$TARGET_LABEL'" >&2
    exit 2
    ;;
esac

cd "$PKG_ROOT"
CARGO_FEATURE_ARGS=()
if [ -n "${TEARLEADS_CORE_OSS:-}" ]; then
  CARGO_FEATURE_ARGS=(--no-default-features)
fi
cargo build --locked --profile release-native -p tearleads-cli "${CARGO_FEATURE_ARGS[@]+"${CARGO_FEATURE_ARGS[@]}"}"

TARGET_DIR="${CARGO_TARGET_DIR:-$PKG_ROOT/target}"
BUILT_BIN="$TARGET_DIR/release-native/$BIN_NAME"
if [ ! -f "$BUILT_BIN" ]; then
  echo "error: expected built CLI binary at $BUILT_BIN" >&2
  exit 1
fi

version_out="$("$BUILT_BIN" --version)"
case "$version_out" in
  "tearleads "[0-9]*.[0-9]*.[0-9]*)
    ;;
  *)
    echo "error: unexpected --version output: $version_out" >&2
    exit 1
    ;;
esac

help_out="$("$BUILT_BIN" --help)"
case "$help_out" in
  *"Usage: tearleads"*)
    ;;
  *)
    echo "error: --help smoke test missing usage header" >&2
    exit 1
    ;;
esac
case "$help_out" in
  *"register [--label <label>] [--accept-terms]"*)
    ;;
  *)
    echo "error: --help smoke test missing register command" >&2
    exit 1
    ;;
esac

cargo_version="${version_out#tearleads }"
if [ -z "$VERSION_TAG" ]; then
  VERSION_TAG="v${cargo_version}"
elif [ "$REQUIRE_VERSION_MATCH" -eq 1 ] && [ "$VERSION_TAG" != "v${cargo_version}" ]; then
  echo "error: version tag '$VERSION_TAG' does not match built binary version 'v${cargo_version}'" >&2
  exit 1
fi

case "$VERSION_TAG" in
  *[!A-Za-z0-9._-]*)
    echo "error: invalid --version-tag '$VERSION_TAG'" >&2
    exit 2
    ;;
esac

STAGE_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

cp "$BUILT_BIN" "$STAGE_DIR/$BIN_NAME"
if [ "$IS_WINDOWS" -eq 0 ]; then
  chmod 0755 "$STAGE_DIR/$BIN_NAME"
fi

mkdir -p "$OUT_DIR"
ARCHIVE_NAME="tearleads-${VERSION_TAG}-${TARGET_LABEL}.${ARCHIVE_EXT}"
ARCHIVE_PATH="$OUT_DIR/$ARCHIVE_NAME"
rm -f "$ARCHIVE_PATH"

if [ "$IS_WINDOWS" -eq 1 ]; then
  if command -v pwsh >/dev/null 2>&1 || command -v powershell >/dev/null 2>&1; then
    PS_BIN="pwsh"
    if ! command -v pwsh >/dev/null 2>&1; then
      PS_BIN="powershell"
    fi
    WIN_SRC="$(cygpath -w "$STAGE_DIR/$BIN_NAME")"
    WIN_DST="$(cygpath -w "$ARCHIVE_PATH")"
    CLI_WIN_SRC="$WIN_SRC" CLI_WIN_DST="$WIN_DST" "$PS_BIN" -NoProfile -NonInteractive -Command \
      "Compress-Archive -LiteralPath \$env:CLI_WIN_SRC -DestinationPath \$env:CLI_WIN_DST -Force"
  elif command -v zip >/dev/null 2>&1; then
    (cd "$STAGE_DIR" && zip -q -9 "$ARCHIVE_PATH" "$BIN_NAME")
  else
    echo "error: neither pwsh/powershell nor zip is available to create $ARCHIVE_NAME" >&2
    exit 1
  fi
else
  tar -czf "$ARCHIVE_PATH" -C "$STAGE_DIR" "$BIN_NAME"
fi

if [ ! -s "$ARCHIVE_PATH" ]; then
  echo "error: packaged archive missing or empty: $ARCHIVE_PATH" >&2
  exit 1
fi

checksum_file="$OUT_DIR/SHA256SUMS.txt"
if command -v sha256sum >/dev/null 2>&1; then
  (
    cd "$OUT_DIR"
    sha256sum "$ARCHIVE_NAME" > SHA256SUMS.txt
    sha256sum -c SHA256SUMS.txt
  )
elif command -v shasum >/dev/null 2>&1; then
  (
    cd "$OUT_DIR"
    shasum -a 256 "$ARCHIVE_NAME" > SHA256SUMS.txt
    shasum -a 256 -c SHA256SUMS.txt
  )
else
  echo "error: neither sha256sum nor shasum is available to generate SHA256SUMS.txt" >&2
  exit 1
fi

bin_bytes="$(wc -c < "$BUILT_BIN" | tr -d ' ')"
archive_bytes="$(wc -c < "$ARCHIVE_PATH" | tr -d ' ')"
echo "Packaged $ARCHIVE_NAME (binary=${bin_bytes}B, archive=${archive_bytes}B)"
echo "Manifest: $checksum_file"
