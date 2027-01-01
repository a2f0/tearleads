#!/usr/bin/env sh

set -eu

fail() {
  echo "Error: $*" >&2
  exit 1
}

assert_contains() {
  value=$1
  expected=$2

  case "$value" in
    *"$expected"*) ;;
    *) fail "expected output to contain '$expected'." ;;
  esac
}

SOURCE_ROOT=$(CDPATH='' cd -P -- "$(dirname -- "$0")/../.." && pwd -P)
FIXTURE_ROOT=$SOURCE_ROOT/scripts/checks/fixtures/openapiCompatibility
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/openapi-compatibility.XXXXXX")

# Git hooks export repository-local variables. Clear them before fixture git
# commands so a run from a hook cannot write to the caller's index or config.
for git_local_env in $(git rev-parse --local-env-vars); do
  unset "$git_local_env"
done

trap 'rm -rf "$TEST_ROOT"' EXIT
trap 'exit 1' HUP INT TERM

CHECK_SCRIPT=$TEST_ROOT/scripts/checks/checkOpenApiCompatibility.sh
mkdir -p "$TEST_ROOT/scripts/checks" "$TEST_ROOT/generated"
cp "$SOURCE_ROOT/scripts/checks/checkOpenApiCompatibility.sh" "$CHECK_SCRIPT"
cp "$SOURCE_ROOT/scripts/checks/checkOpenApiRefinementCompatibility.ts" "$TEST_ROOT/scripts/checks/"
cp "$SOURCE_ROOT/.mise.toml" "$TEST_ROOT/.mise.toml"
git init --quiet --initial-branch=main "$TEST_ROOT"
git -C "$TEST_ROOT" config commit.gpgsign false
git -C "$TEST_ROOT" config user.email test@tearleads.com
git -C "$TEST_ROOT" config user.name "OpenAPI compatibility test"

use_fixture() {
  cp "$FIXTURE_ROOT/$1" "$TEST_ROOT/generated/openapi.json"
}

commit_fixture() {
  use_fixture "$1"
  git -C "$TEST_ROOT" add generated/openapi.json
  git -C "$TEST_ROOT" commit --quiet -m "$2"
  git -C "$TEST_ROOT" rev-parse HEAD
}

run_openapi_check() (
  base_ref=$1
  shift
  cd "$TEST_ROOT"
  exec env \
    GITHUB_ACTIONS='' \
    MISE_CONFIG_FILE="$SOURCE_ROOT/.mise.toml" \
    OPENAPI_BASE_REF="$base_ref" \
    "$@" \
    "$CHECK_SCRIPT"
)

expect_openapi_fails() {
  base_ref=$1
  fail_message=$2
  expected_substring=$3
  expected_exit=$4
  shift 4

  if LAST_CHECK_OUTPUT=$(run_openapi_check "$base_ref" "$@" 2>&1); then
    fail "$fail_message"
  else
    check_exit=$?
  fi
  if [ -n "$expected_exit" ] && [ "$check_exit" -ne "$expected_exit" ]; then
    fail "$fail_message (expected exit $expected_exit, received $check_exit): $LAST_CHECK_OUTPUT"
  fi
  assert_contains "$LAST_CHECK_OUTPUT" "$expected_substring"
}

expect_openapi_passes() {
  base_ref=$1
  fail_message=$2
  expected_substring=$3
  shift 3

  LAST_CHECK_OUTPUT=$(run_openapi_check "$base_ref" "$@" 2>&1) ||
    fail "$fail_message: $LAST_CHECK_OUTPUT"
  if [ -n "$expected_substring" ]; then
    assert_contains "$LAST_CHECK_OUTPUT" "$expected_substring"
  fi
}

base_commit=$(commit_fixture base.json "base contract")
git -C "$TEST_ROOT" update-ref refs/remotes/origin/main "$base_commit"
revision_commit=$(commit_fixture additive.json "add optional request property")

if override_output=$(
  cd "$TEST_ROOT"
  OASDIFF_BIN="$TEST_ROOT/missing-oasdiff" "$CHECK_SCRIPT" 2>&1
); then
  fail "a missing OASDIFF_BIN override was accepted."
fi
assert_contains "$override_output" "OASDIFF_BIN is not executable"

printf '#!/bin/sh\nprintf "oasdiff version 0.0.0\\n"\n' >"$TEST_ROOT/stale-oasdiff"
chmod +x "$TEST_ROOT/stale-oasdiff"
if stale_output=$(
  cd "$TEST_ROOT"
  OASDIFF_BIN="$TEST_ROOT/stale-oasdiff" "$CHECK_SCRIPT" 2>&1
); then
  fail "an unpinned OASDIFF_BIN override was accepted."
fi
assert_contains "$stale_output" "expected oasdiff version"

oasdiff_pin=$(sed -n 's/^"github:oasdiff\/oasdiff" = "\([^"]*\)"$/\1/p' "$SOURCE_ROOT/.mise.toml")
[ -n "$oasdiff_pin" ] || fail "could not read the oasdiff pin."
cat >"$TEST_ROOT/pinned-oasdiff" <<'EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'oasdiff version %s\n' "$OASDIFF_TEST_PIN"
else
  printf '%s\n' "$*" >>"$OASDIFF_TEST_MARKER"
  exec mise exec github:oasdiff/oasdiff -- oasdiff "$@"
fi
EOF
chmod +x "$TEST_ROOT/pinned-oasdiff"
expect_openapi_passes \
  "$revision_commit" \
  "a correctly pinned OASDIFF_BIN override should run the comparison." \
  "$revision_commit" \
  OASDIFF_BIN="$TEST_ROOT/pinned-oasdiff" \
  OASDIFF_TEST_PIN="$oasdiff_pin" \
  OASDIFF_TEST_MARKER="$TEST_ROOT/oasdiff-invocations"
[ -s "$TEST_ROOT/oasdiff-invocations" ] ||
  fail "the pinned OASDIFF_BIN override did not run the comparison."

# Keep the repository data isolated while resolving the real script from a
# nested working directory. Real branches may carry temporary ignore entries.
mkdir -p "$TEST_ROOT/nested"
relative_output=$(
  cd "$TEST_ROOT/nested"
  GITHUB_ACTIONS='' \
    OPENAPI_BASE_REF=HEAD \
    OASDIFF_BIN="$TEST_ROOT/pinned-oasdiff" \
    OASDIFF_TEST_PIN="$oasdiff_pin" \
    OASDIFF_TEST_MARKER="$TEST_ROOT/oasdiff-invocations" \
    MISE_CONFIG_FILE="$SOURCE_ROOT/.mise.toml" \
    ../scripts/checks/checkOpenApiCompatibility.sh
) || fail "a relative OpenAPI script path should resolve its own tool pin."
assert_contains "$relative_output" "against HEAD"

# CI exports OPENAPI_BASE_REF/GITHUB_BASE_REF for the real repository check;
# those refs cannot resolve inside the fixture repository, so clear them.
expect_openapi_passes '' \
  "fallback comparison against origin/main should pass." \
  "origin/main ($base_commit)" \
  GITHUB_BASE_REF=''

expect_openapi_passes "$revision_commit" \
  "explicit comparison against revision commit should pass." \
  "$revision_commit"

use_fixture breaking.json
expect_openapi_fails \
  "$revision_commit" \
  "a required request property was accepted as compatible." \
  "[request-property-became-required]" \
  1
assert_contains "$LAST_CHECK_OUTPUT" "name"

IGNORE_FILE=$TEST_ROOT/scripts/checks/openApiCompatibilityErrors.ignore
CUSTOM_IGNORE_FILE=$TEST_ROOT/scripts/checks/openApiCustomCompatibility.ignore

printf '%s\n' 'POST /widgets has a stale ignored error' >"$IGNORE_FILE"
use_fixture additive.json
expect_openapi_fails \
  "$revision_commit" \
  "an unused OpenAPI compatibility ignore entry was accepted." \
  "unused OpenAPI compatibility ignore entry" \
  ''
rm "$IGNORE_FILE"

assert_ignore_waives_error() {
  expect_openapi_fails "$1" "$2" "$3" ''
  printf '%s\n' "$4" >"$IGNORE_FILE"
  expect_openapi_passes "$1" "$5" ''
}

use_fixture maxLength.json
assert_ignore_waives_error \
  "$base_commit" \
  "a request maxLength tightening was accepted without an ignore." \
  "[request-property-max-length-set]" \
  "POST /widgets the \`name\` request property's maxLength was set to \`10\`" \
  "an exact request maxLength compatibility ignore should pass."
rm "$IGNORE_FILE"

max_items_base_commit=$(commit_fixture maxItemsBase.json "add unbounded request array")
use_fixture maxItems.json
expect_openapi_fails \
  "$max_items_base_commit" \
  "a request maxItems tightening was accepted without an ignore." \
  "request maxItems constraint(s) tightened" \
  ''
max_items_diagnostic=$(
  printf '%s\n' "$LAST_CHECK_OUTPUT" |
    sed -n 's/^  \(POST \/widgets: .*request maxItems.*\)$/\1/p'
)
[ -n "$max_items_diagnostic" ] ||
  fail "could not extract the maxItems compatibility diagnostic."
printf '%s\n' \
  "# #2096; remove after merge to main." \
  "$max_items_diagnostic" \
  >"$CUSTOM_IGNORE_FILE"
# oasdiff 1.31 also detects this bound. Each independent guard must be
# acknowledged; a custom waiver alone must not silence the upstream check.
assert_ignore_waives_error \
  "$max_items_base_commit" \
  "a custom waiver must not bypass oasdiff's maxItems check." \
  "[request-property-max-items-set]" \
  "POST /widgets the \`tags\` request property's maxItems was set to \`10\`" \
  "an exact request maxItems compatibility ignore should pass."
rm "$CUSTOM_IGNORE_FILE" "$IGNORE_FILE"

max_items_ref_base_commit=$(commit_fixture maxItemsRefBase.json "add referenced unbounded request array")
use_fixture maxItemsRef.json
expect_openapi_fails \
  "$max_items_ref_base_commit" \
  "a referenced request maxItems tightening was accepted." \
  "POST /widgets: 1 request maxItems constraint(s) tightened" \
  ''

use_fixture refinementAdded.json
expect_openapi_fails \
  "$revision_commit" \
  "an added runtime refinement was accepted as compatible." \
  "request.unique-widget-name" \
  1 \
  OPENAPI_ALLOW_REFINEMENT_TIGHTENING=''

printf '%s\n' \
  "# #2096; remove after merge to main." \
  "POST /widgets: request refinement 'request.unique-widget-name' was added; existing clients were not rejected by it." \
  >"$CUSTOM_IGNORE_FILE"
expect_openapi_passes \
  "$revision_commit" \
  "an exact runtime-refinement compatibility ignore should pass." \
  "Ignored intentional custom compatibility change"

printf '%s\n' "POST /widgets: stale runtime refinement" >"$CUSTOM_IGNORE_FILE"
expect_openapi_fails \
  "$revision_commit" \
  "an unused runtime-refinement compatibility ignore was accepted." \
  "unused custom OpenAPI compatibility ignore entry" \
  ''
rm "$CUSTOM_IGNORE_FILE"

expect_openapi_passes \
  "$revision_commit" \
  "OPENAPI_ALLOW_REFINEMENT_TIGHTENING=1 should let the check pass." \
  "Allowed by OPENAPI_ALLOW_REFINEMENT_TIGHTENING=1" \
  OPENAPI_ALLOW_REFINEMENT_TIGHTENING=1

refinement_commit=$(commit_fixture refinementAdded.json "add runtime refinement")
use_fixture additive.json
expect_openapi_passes \
  "$refinement_commit" \
  "removing a request refinement loosens the contract and must pass." \
  "$refinement_commit"

use_fixture refinementResponse.json
expect_openapi_passes \
  "$revision_commit" \
  "adding a response refinement narrows server output and must pass." \
  "$revision_commit"

response_commit=$(commit_fixture refinementResponse.json "add response refinement")
use_fixture additive.json
expect_openapi_fails \
  "$response_commit" \
  "a removed response refinement was accepted as compatible." \
  "response.widget-count-consistent" \
  1 \
  OPENAPI_ALLOW_REFINEMENT_TIGHTENING=''

echo "OpenAPI compatibility regression fixtures passed."
