#!/usr/bin/env sh
# Run the default CodeQL JavaScript/TypeScript security suite on a committed
# Tearleads revision in a fresh directory outside the checkout.
# See docs/developer/static-analysis.md#on-demand-codeql-scan.

set -eu

SCAN_ROOT=${SCAN_ROOT:-$(CDPATH='' cd -P -- "$(dirname -- "$0")/../.." && pwd -P)}
SCAN_ROOT=$(CDPATH='' cd -P -- "$SCAN_ROOT" && pwd -P)
SCAN_REF=${SCAN_REF:-HEAD}
CODEQL_THREADS=${CODEQL_THREADS:-4}
CODEQL_RAM=${CODEQL_RAM:-8192}
CODEQL_REPORTS_DIR=${CODEQL_REPORTS_DIR:-"$HOME/codeql-reports"}
SCAN_SUITE=codeql/javascript-queries:codeql-suites/javascript-code-scanning.qls

resolve_reports_dir() {
  raw=$1
  case "$raw" in
    /*) abs=$raw ;;
    *) abs="$PWD/$raw" ;;
  esac

  probe=$abs
  tail=""
  while [ ! -d "$probe" ]; do
    parent=$(dirname -- "$probe")
    base=$(basename -- "$probe")
    if [ "$parent" = "$probe" ]; then
      break
    fi
    if [ "$base" = ".." ]; then
      printf 'CODEQL_REPORTS_DIR must not contain unresolved .. segments: %s\n' "$raw" >&2
      return 1
    fi
    if [ "$base" != "." ]; then
      tail=${tail:+"$base/$tail"}
      tail=${tail:-"$base"}
    fi
    probe=$parent
  done

  resolved_base=$(CDPATH='' cd -P -- "$probe" && pwd -P)
  if [ -n "$tail" ]; then
    printf '%s/%s\n' "${resolved_base%/}" "$tail"
  else
    printf '%s\n' "$resolved_base"
  fi
}

resolve_codeql_cli() {
  if [ -n "${CODEQL_CLI:-}" ]; then
    if [ -x "$CODEQL_CLI" ]; then
      printf '%s\n' "$CODEQL_CLI"
      return 0
    fi
    printf 'CODEQL_CLI is not executable: %s\n' "$CODEQL_CLI" >&2
    return 1
  fi

  if found=$(command -v codeql 2>/dev/null); then
    printf '%s\n' "$found"
    return 0
  fi

  found_bundle=""
  bundle_count=0
  for candidate in "$HOME"/.local/share/codeql/*/codeql/codeql; do
    if [ -x "$candidate" ]; then
      found_bundle=$candidate
      bundle_count=$((bundle_count + 1))
    fi
  done
  if [ "$bundle_count" -eq 1 ]; then
    printf '%s\n' "$found_bundle"
    return 0
  fi
  if [ "$bundle_count" -gt 1 ]; then
    printf '%s\n' \
      'Multiple CodeQL bundles found under ~/.local/share/codeql/; set CODEQL_CLI to the exact executable to run.' >&2
    return 1
  fi

  printf '%s\n' \
    'CodeQL CLI not found. Set CODEQL_CLI, add codeql to PATH, or install a verified bundle under ~/.local/share/codeql/<version>/codeql/codeql.' >&2
  return 1
}

CODEQL_REPORTS_DIR=$(resolve_reports_dir "$CODEQL_REPORTS_DIR")
case "$CODEQL_REPORTS_DIR" in
  "$SCAN_ROOT" | "$SCAN_ROOT"/*)
    printf 'CODEQL_REPORTS_DIR must be outside the repository checkout: %s\n' "$CODEQL_REPORTS_DIR" >&2
    exit 1
    ;;
esac

CODEQL_CLI=$(resolve_codeql_cli)
SCAN_SHA=$(git -C "$SCAN_ROOT" rev-parse --verify "${SCAN_REF}^{commit}")

mkdir -p "$CODEQL_REPORTS_DIR"
CODEQL_REPORTS_DIR=$(CDPATH='' cd -P -- "$CODEQL_REPORTS_DIR" && pwd -P)
case "$CODEQL_REPORTS_DIR" in
  "$SCAN_ROOT" | "$SCAN_ROOT"/*)
    printf 'CODEQL_REPORTS_DIR must be outside the repository checkout: %s\n' "$CODEQL_REPORTS_DIR" >&2
    exit 1
    ;;
esac

SCAN_DIR=$(mktemp -d "$CODEQL_REPORTS_DIR/tearleads-codeql.XXXXXX")
mkdir -p "$SCAN_DIR/source"

git -C "$SCAN_ROOT" status --short > "$SCAN_DIR/worktree-status.txt"
git -C "$SCAN_ROOT" archive --output="$SCAN_DIR/source.tar" "$SCAN_SHA"
tar -xf "$SCAN_DIR/source.tar" -C "$SCAN_DIR/source"
rm -f "$SCAN_DIR/source.tar"
printf '%s\n' "$SCAN_SHA" > "$SCAN_DIR/commit.txt"

"$CODEQL_CLI" version --format=json > "$SCAN_DIR/codeql-version.json"
"$CODEQL_CLI" resolve packs --format=json > "$SCAN_DIR/packs.json"
"$CODEQL_CLI" resolve queries "$SCAN_SUITE" --format=json \
  > "$SCAN_DIR/queries.json"

SCAN_STARTED=$(date +%s)
if ! "$CODEQL_CLI" database create "$SCAN_DIR/database" \
  --language=javascript-typescript --source-root="$SCAN_DIR/source" \
  --threads="$CODEQL_THREADS" --ram="$CODEQL_RAM" \
  > "$SCAN_DIR/extract.log" 2>&1; then
  tail -40 "$SCAN_DIR/extract.log" >&2
  printf 'Extraction failed; artifacts: %s\n' "$SCAN_DIR" >&2
  exit 1
fi

SCAN_EXTRACTED=$(date +%s)
if ! "$CODEQL_CLI" database analyze "$SCAN_DIR/database" "$SCAN_SUITE" \
  --format=sarif-latest --output="$SCAN_DIR/results.sarif" \
  --sarif-add-snippets --sarif-include-query-help=always \
  --threads="$CODEQL_THREADS" --ram="$CODEQL_RAM" \
  > "$SCAN_DIR/analyze.log" 2>&1; then
  tail -40 "$SCAN_DIR/analyze.log" >&2
  printf 'Analysis failed; artifacts: %s\n' "$SCAN_DIR" >&2
  exit 1
fi

SCAN_FINISHED=$(date +%s)
printf 'extraction_seconds=%s\nanalysis_seconds=%s\n' \
  "$((SCAN_EXTRACTED - SCAN_STARTED))" "$((SCAN_FINISHED - SCAN_EXTRACTED))" \
  > "$SCAN_DIR/timing.txt"
printf 'CodeQL artifacts: %s\n' "$SCAN_DIR"
