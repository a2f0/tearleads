#!/bin/sh
set -eu

PACKAGE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$PACKAGE_DIR/dist"

SQLITE3MC_VERSION="2.6.1"
SQLITE_VERSION="3.54.0"
SQLITE_VERSION_NUMBER="3540000"
ARCHIVE_SHA256="aba121490fd6123bcbef8404ee26df9b26c0301063781e2aa31f05aed6f48384"

ARCHIVE_NAME="sqlite3mc-${SQLITE3MC_VERSION}-sqlite-${SQLITE_VERSION}-wasm.zip"
ARCHIVE_URL="https://github.com/utelle/SQLite3MultipleCiphers/releases/download/v${SQLITE3MC_VERSION}/${ARCHIVE_NAME}"
EXTRACTED_DIR="sqlite3mc-wasm-${SQLITE_VERSION_NUMBER}"

VERSION_STAMP="$DIST_DIR/.sqlite3mc-version"
if [ -f "$DIST_DIR/jswasm/sqlite3.wasm" ] &&
  [ -f "$VERSION_STAMP" ] &&
  [ "$(cat "$VERSION_STAMP")" = "$ARCHIVE_NAME" ]; then
  echo "sqlite3.wasm already exists in $DIST_DIR/jswasm, skipping download."
  exit 0
fi

WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

echo "Downloading ${ARCHIVE_NAME}..."
curl -fsSL -o "$WORK_DIR/$ARCHIVE_NAME" "$ARCHIVE_URL"
# Git Bash provides sha256sum; macOS provides shasum.
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s  %s\n' "$ARCHIVE_SHA256" "$WORK_DIR/$ARCHIVE_NAME" |
    sha256sum -c -
else
  printf '%s  %s\n' "$ARCHIVE_SHA256" "$WORK_DIR/$ARCHIVE_NAME" |
    shasum -a 256 -c -
fi

extract_archive() {
  archive="$1"
  dest="$2"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$archive" -d "$dest"
    return
  fi
  # Newer Git for Windows / windows-2025 runner images omit unzip; fall back to
  # Windows' bundled bsdtar (Git Bash's GNU tar cannot read .zip) or pwsh.
  if command -v cygpath >/dev/null 2>&1; then
    win_root="${SYSTEMROOT:-${SystemRoot:-C:/Windows}}"
    win_tar="$(cygpath -u "$win_root")/System32/tar.exe"
    win_archive="$(cygpath -w "$archive")"
    win_dest="$(cygpath -w "$dest")"
    if [ -x "$win_tar" ]; then
      "$win_tar" -xf "$win_archive" -C "$win_dest"
      return
    fi
    if command -v pwsh >/dev/null 2>&1; then
      # shellcheck disable=SC2016 # $env:... is expanded by PowerShell, not sh.
      ARCHIVE_PATH="$win_archive" DEST_PATH="$win_dest" \
        pwsh -NoProfile -NonInteractive -Command \
        'Expand-Archive -LiteralPath $env:ARCHIVE_PATH -DestinationPath $env:DEST_PATH -Force'
      return
    fi
  fi
  echo "error: unzip (or Windows tar.exe / pwsh) is required to extract $archive" >&2
  return 1
}

echo "Extracting..."
extract_archive "$WORK_DIR/$ARCHIVE_NAME" "$WORK_DIR"

rm -rf "$DIST_DIR"
mkdir -p "$DIST_DIR"

cp -r "$WORK_DIR/$EXTRACTED_DIR/jswasm" "$DIST_DIR/jswasm"
printf '%s\n' "$ARCHIVE_NAME" > "$VERSION_STAMP"

echo "Build complete: $DIST_DIR/jswasm"
ls -lh "$DIST_DIR/jswasm/"
