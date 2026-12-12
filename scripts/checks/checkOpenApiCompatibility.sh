#!/usr/bin/env sh

set -eu

OPENAPI_PATH=generated/openapi.json
ERROR_IGNORE_PATH=scripts/checks/openApiCompatibilityErrors.ignore
CUSTOM_IGNORE_PATH=scripts/checks/openApiCustomCompatibility.ignore

fail() {
  echo "Error: $*" >&2
  exit 1
}

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -P -- "$script_dir/../.." && pwd -P) ||
  fail "OpenAPI compatibility must run inside a Git repository."

for name in $(git rev-parse --local-env-vars); do unset "$name"; done
# Keep explicit tool paths relative to the caller when changing directories.
case "${OASDIFF_BIN:-}" in ""|/*|[A-Za-z]:/*) ;; *) OASDIFF_BIN="$PWD/$OASDIFF_BIN" ;; esac
cd "$REPO_ROOT"
git_root=$(git rev-parse --show-toplevel)
if [ "$(CDPATH='' cd -P -- "$git_root" && pwd -P)" != "$REPO_ROOT" ]; then
  echo "This command requires its own Git checkout: $REPO_ROOT" >&2
  exit 1
fi

if [ -n "${OASDIFF_BIN:-}" ]; then
  [ -x "$OASDIFF_BIN" ] || fail "OASDIFF_BIN is not executable: $OASDIFF_BIN"
  oasdiff_pin=$(sed -n 's/^"github:oasdiff\/oasdiff" = "\([^"]*\)"$/\1/p' "$script_dir/../../.mise.toml")
  [ -n "$oasdiff_pin" ] || fail "could not read the oasdiff pin from .mise.toml."
  oasdiff_version=$("$OASDIFF_BIN" --version) ||
    fail "OASDIFF_BIN could not report its version."
  [ "$oasdiff_version" = "oasdiff version $oasdiff_pin" ] ||
    fail "OASDIFF_BIN reports '$oasdiff_version'; expected oasdiff version $oasdiff_pin."
else
  command -v mise >/dev/null 2>&1 ||
    fail "mise is unavailable. Install mise, then run 'mise install github:oasdiff/oasdiff'."
fi

run_oasdiff() {
  if [ -n "${OASDIFF_BIN:-}" ]; then
    "$OASDIFF_BIN" "$@"
  else
    mise exec github:oasdiff/oasdiff -- oasdiff "$@"
  fi
}

[ -f "$OPENAPI_PATH" ] || fail "$OPENAPI_PATH does not exist."

resolve_commit() {
  ref=$1
  commit=$(git rev-parse --verify "${ref}^{commit}" 2>/dev/null) ||
    fail "cannot resolve OpenAPI base '$ref'. Fetch it or set OPENAPI_BASE_REF to a local commit."
  printf '%s\n' "$commit"
}

if [ -n "${OPENAPI_BASE_REF:-}" ]; then
  base_description=$OPENAPI_BASE_REF
  base_commit=$(resolve_commit "$OPENAPI_BASE_REF")
elif [ -n "${GITHUB_BASE_REF:-}" ]; then
  base_description="origin/$GITHUB_BASE_REF"
  base_commit=$(resolve_commit "$base_description")
else
  base_description=origin/main
  base_tip=$(resolve_commit "$base_description")
  base_commit=$(git merge-base HEAD "$base_tip") ||
    fail "cannot find a merge base between HEAD and $base_description."
fi

base_spec="$base_commit:$OPENAPI_PATH"
# The spec moved from docs/openapi.json to generated/openapi.json. Delete this
# fallback once main contains generated/openapi.json.
git cat-file -e "$base_spec" 2>/dev/null ||
  base_spec="$base_commit:docs/openapi.json"
git cat-file -e "$base_spec" 2>/dev/null ||
  fail "$OPENAPI_PATH does not exist at $base_description ($base_commit)."

echo "Checking $OPENAPI_PATH compatibility against $base_description ($base_commit)..."

command -v bun >/dev/null 2>&1 ||
  fail "bun is unavailable; it is required for the runtime-refinement check."

# Run compatibility checks the pinned oasdiff cannot currently express,
# including runtime-refinement direction and request maxItems tightening. The
# helper lives next to this script, not in $REPO_ROOT, so fixture repositories
# exercise the real implementation.
base_spec_file=$(mktemp "${TMPDIR:-/tmp}/openapi-base.XXXXXX")
trap 'rm -f "$base_spec_file"' EXIT
git cat-file blob "$base_spec" >"$base_spec_file"


if [ -f "$CUSTOM_IGNORE_PATH" ]; then
  bun "$script_dir/checkOpenApiRefinementCompatibility.ts" \
    "$base_spec_file" "$OPENAPI_PATH" "$CUSTOM_IGNORE_PATH"
else
  bun "$script_dir/checkOpenApiRefinementCompatibility.ts" \
    "$base_spec_file" "$OPENAPI_PATH"
fi
rm -f "$base_spec_file"
trap - EXIT

set -- breaking "$base_spec" "$OPENAPI_PATH" \
  --fail-on WARN \
  --allow-external-refs=false

if [ -f "$ERROR_IGNORE_PATH" ]; then
  ignore_entries=$(sed -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' \
    "$ERROR_IGNORE_PATH")
  while IFS= read -r ignored_error || [ -n "$ignored_error" ]; do
    case "$ignored_error" in
      ''|'#'*) continue ;;
    esac
    reduced_ignore=$(mktemp "${TMPDIR:-/tmp}/openapi-ignore.XXXXXX")
    reduced_output=$(mktemp "${TMPDIR:-/tmp}/openapi-output.XXXXXX")
    trap 'rm -f "$reduced_ignore" "$reduced_output"' EXIT
    # `awk -v` interprets backslash escapes, so an entry quoting a regex would
    # never match its own line; ENVIRON hands the text over verbatim.
    IGNORED_ERROR="$ignored_error" awk '
      BEGIN { removed = 0; ignored_error = ENVIRON["IGNORED_ERROR"] }
      !removed && $0 == ignored_error { removed = 1; next }
      { print }
    ' "$ERROR_IGNORE_PATH" >"$reduced_ignore"
    reduced_exit=0
    run_oasdiff "$@" \
      --err-ignore "$reduced_ignore" \
      --warn-ignore "$reduced_ignore" \
      --format text --color never >"$reduced_output" 2>&1 ||
      reduced_exit=$?
    if [ "$reduced_exit" -eq 0 ]; then
      fail "unused OpenAPI compatibility ignore entry: $ignored_error"
    fi
    [ "$reduced_exit" -eq 1 ] || {
      cat "$reduced_output" >&2
      fail "oasdiff failed while validating the error ignore file."
    }
    rm -f "$reduced_ignore" "$reduced_output"
    trap - EXIT
  done <<EOF
$ignore_entries
EOF
  set -- "$@" --err-ignore "$ERROR_IGNORE_PATH" \
    --warn-ignore "$ERROR_IGNORE_PATH"
fi

if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  set -- "$@" --format githubactions
else
  set -- "$@" --format text --color never
fi

run_oasdiff "$@"
