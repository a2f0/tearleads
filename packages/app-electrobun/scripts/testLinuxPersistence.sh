#!/bin/sh

set -eu

if [ "$(uname -s)" != "Linux" ]; then
  echo "The Electrobun persistence smoke test requires Linux." >&2
  exit 1
fi

if [ -z "${DISPLAY:-}" ]; then
  echo "The Electrobun persistence smoke test requires an X11 DISPLAY." >&2
  exit 1
fi

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
package_dir=$(CDPATH='' cd -- "$script_dir/.." && pwd)
devtools_url="http://127.0.0.1:9222/json"
original_xauthority=${XAUTHORITY:-}
release_bundle=${TEARLEADS_LINUX_RELEASE_DIR:-}
if [ -n "$release_bundle" ] && [ ! -x "$release_bundle/bin/launcher" ]; then
  echo "Missing packaged Linux launcher: $release_bundle/bin/launcher" >&2
  exit 1
fi
if [ -z "$original_xauthority" ] && [ -n "${HOME:-}" ] && [ -f "$HOME/.Xauthority" ]; then
  original_xauthority="$HOME/.Xauthority"
fi

smoke_root=""
app_pid=""
round_log=""

stop_app() {
  if [ -z "$app_pid" ]; then
    return
  fi

  if kill -0 "$app_pid" 2>/dev/null; then
    # Ask the native window to close. Signaling the process group also kills
    # CEF's storage processes before its profile has finished flushing.
    if ! "$smoke_root/close-app" "$app_pid"; then
      echo "Could not request a native app-window close:" >&2
      cat "$round_log" >&2
      return 1
    fi
    attempt=0
    while kill -0 "$app_pid" 2>/dev/null && [ "$attempt" -lt 150 ]; do
      attempt=$((attempt + 1))
      sleep 0.1
    done
    if kill -0 "$app_pid" 2>/dev/null; then
      echo "Electrobun did not exit after the native close request:" >&2
      cat "$round_log" >&2
      return 1
    fi
  fi
  if ! wait "$app_pid"; then
    echo "Electrobun exited unsuccessfully:" >&2
    cat "$round_log" >&2
    return 1
  fi
  # CEF helpers can finish just after the launcher. Require the group to drain
  # within a bounded grace period before reopening its profile.
  attempt=0
  while /bin/kill -0 -- "-$app_pid" 2>/dev/null && [ "$attempt" -lt 150 ]; do
    attempt=$((attempt + 1))
    sleep 0.1
  done
  if /bin/kill -0 -- "-$app_pid" 2>/dev/null; then
    echo "Electrobun left processes alive after its launcher exited:" >&2
    cat "$round_log" >&2
    return 1
  fi
  app_pid=""
}

cleanup() {
  # Forced termination is failure cleanup only, never a successful test round.
  if [ -n "$app_pid" ]; then
    /bin/kill -KILL -- "-$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  case "$smoke_root" in
    /tmp/tearleads-electrobun-persistence-*) rm -rf -- "$smoke_root" ;;
  esac
}

trap cleanup EXIT
trap 'exit 1' INT TERM

assert_cef_launch() {
  if ! grep -q "CEF EVENT LOOP STARTED" "$round_log"; then
    echo "Electrobun did not select CEF:" >&2
    cat "$round_log" >&2
    exit 1
  fi

  if grep -q "GLXBadWindow" "$round_log"; then
    echo "Electrobun reported GLXBadWindow:" >&2
    cat "$round_log" >&2
    exit 1
  fi
}

start_app() {
  round_log="$smoke_root/$1.log"
  if [ -n "$release_bundle" ]; then
    set -- "$release_bundle/bin/launcher"
  else
    set -- sh "$package_dir/scripts/runElectronbun.sh" dev
  fi
  if [ -n "$original_xauthority" ]; then
    setsid env \
      HOME="$smoke_root/home" \
      TEARLEADS_ELECTROBUN_PACKAGE_DIR="$package_dir" \
      XAUTHORITY="$original_xauthority" \
      XDG_CACHE_HOME="$smoke_root/cache" \
      XDG_DATA_HOME="$smoke_root/data" \
      ELECTROBUN_CEF_REMOTE_DEBUGGING_PORT=9222 \
      "$@" >"$round_log" 2>&1 &
  else
    setsid env \
      HOME="$smoke_root/home" \
      TEARLEADS_ELECTROBUN_PACKAGE_DIR="$package_dir" \
      XDG_CACHE_HOME="$smoke_root/cache" \
      XDG_DATA_HOME="$smoke_root/data" \
      ELECTROBUN_CEF_REMOTE_DEBUGGING_PORT=9222 \
      "$@" >"$round_log" 2>&1 &
  fi
  app_pid=$!

  attempt=0
  while [ "$attempt" -lt 900 ]; do
    if curl --fail --max-time 1 --silent "$devtools_url" >/dev/null; then
      return
    fi
    if ! kill -0 "$app_pid" 2>/dev/null; then
      echo "Electrobun exited during startup:" >&2
      cat "$round_log" >&2
      exit 1
    fi
    attempt=$((attempt + 1))
    sleep 0.2
  done

  echo "Timed out waiting for the CEF DevTools endpoint:" >&2
  cat "$round_log" >&2
  exit 1
}

if curl --fail --max-time 1 --silent "$devtools_url" >/dev/null 2>&1; then
  echo "CEF DevTools port 9222 is already in use." >&2
  exit 1
fi

smoke_root=$(mktemp -d /tmp/tearleads-electrobun-persistence-XXXXXX)
cc -Wall -Wextra -Werror "$script_dir/closeLinuxApp.c" \
  -o "$smoke_root/close-app" -lX11 -lXRes
mkdir -p "$smoke_root/home" "$smoke_root/cache" "$smoke_root/data"
first_state="$smoke_root/first-state.json"

if [ -z "$release_bundle" ]; then
  env \
    HOME="$smoke_root/home" \
    TEARLEADS_ELECTROBUN_PACKAGE_DIR="$package_dir" \
    XDG_CACHE_HOME="$smoke_root/cache" \
    XDG_DATA_HOME="$smoke_root/data" \
    sh "$package_dir/scripts/runElectronbun.sh" build:dev
fi

start_app first
if ! bun "$script_dir/probeCefPersistence.ts" first >"$first_state"; then
  cat "$round_log" >&2
  exit 1
fi
stop_app
assert_cef_launch

expected_db_file=$(bun -e 'import { createHash } from "node:crypto"; const { databaseName } = await Bun.file(process.argv[1]).json(); if (typeof databaseName !== "string" || !databaseName) process.exit(1); process.stdout.write(createHash("sha256").update(databaseName, "utf8").digest("hex") + ".sqlite3");' "$first_state")
if [ -z "$(find "$smoke_root/data" -path "*/native-engine/$expected_db_file" -size +0c)" ]; then
  echo "Expected populated native Rust engine database $expected_db_file under $smoke_root/data." >&2
  exit 1
fi

start_app reopen
if ! bun "$script_dir/probeCefPersistence.ts" reopen "$first_state"; then
  cat "$round_log" >&2
  exit 1
fi
stop_app
assert_cef_launch

echo "Electrobun Linux CEF persistence smoke test passed."
