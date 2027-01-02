#!/usr/bin/env bash

set -euo pipefail

PKG_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"

BOLERO_VERSION="${BOLERO_VERSION:-0.13.5}"
FUZZ_TIME="${FUZZ_TIME:-10s}"
FUZZ_SCOPE="${FUZZ_SCOPE:-all}"
FUZZ_SANITIZER="${FUZZ_SANITIZER:-address}"
FUZZ_TOOLCHAIN="${FUZZ_TOOLCHAIN:-}"
FUZZ_TARGETS="${FUZZ_TARGETS:-}"
FUZZ_TARGET_DIR="${FUZZ_TARGET_DIR:-}"
FUZZ_CRASHES_DIR="${FUZZ_CRASHES_DIR:-}"
# Where each target's corpus is kept between runs. Without it, a run starts from
# the committed seeds and discards what it finds.
FUZZ_CORPUS_DIR="${FUZZ_CORPUS_DIR:-}"
SEEDS_DIR="$PKG_ROOT/crates/tearleads-fuzz/seeds"

# Resolve caller-supplied relative paths before changing directory to $PKG_ROOT
# so e.g. `FUZZ_TARGET_DIR=packages/core/target/fuzz` from repo root maps to
# `<repo>/packages/core/target/fuzz` rather than doubling `packages/core/`.
if [ -n "$FUZZ_TARGET_DIR" ]; then
  case "$FUZZ_TARGET_DIR" in
    /*) ;;
    *) FUZZ_TARGET_DIR="$PWD/$FUZZ_TARGET_DIR" ;;
  esac
fi
if [ -n "$FUZZ_CRASHES_DIR" ]; then
  case "$FUZZ_CRASHES_DIR" in
    /*) ;;
    *) FUZZ_CRASHES_DIR="$PWD/$FUZZ_CRASHES_DIR" ;;
  esac
fi
if [ -n "$FUZZ_CORPUS_DIR" ]; then
  case "$FUZZ_CORPUS_DIR" in
    /*) ;;
    *) FUZZ_CORPUS_DIR="$PWD/$FUZZ_CORPUS_DIR" ;;
  esac
  mkdir -p "$FUZZ_CORPUS_DIR"
fi

cd "$PKG_ROOT"

if ! command -v cargo-bolero >/dev/null 2>&1; then
  cat >&2 <<EOF
error: cargo-bolero is not installed on PATH.
Install the pinned Bolero runner (${BOLERO_VERSION}) with:
  cargo install --locked --version ${BOLERO_VERSION} cargo-bolero
EOF
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "error: bun is required to hydrate ASCII .hex seed corpora" >&2
  exit 1
fi

if [ ! -d "$SEEDS_DIR" ]; then
  echo "error: seed corpus directory not found at $SEEDS_DIR" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tearleads-libfuzzer.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

HYDRATED_DIR="$WORK_DIR/hydrated"
SEED_MANIFEST="$WORK_DIR/seed-manifest.tsv"
mkdir -p "$HYDRATED_DIR"

if [ -n "$FUZZ_CRASHES_DIR" ]; then
  CRASH_BASE="$FUZZ_CRASHES_DIR"
  mkdir -p "$CRASH_BASE"
else
  CRASH_BASE="$WORK_DIR/crashes"
  mkdir -p "$CRASH_BASE"
fi

# Hydrate UTF-8 ASCII `.hex` seed files into binary libFuzzer corpus folders
# inside $WORK_DIR so the repository stays 100% free of committed binary files
# and underscore `__fuzz__` directories.
bun "$PKG_ROOT/scripts/libfuzzerCorpus.ts" hydrate "$SEEDS_DIR" "$HYDRATED_DIR" "$SEED_MANIFEST"

COMMON_FLAGS=(
  --manifest-path "$PKG_ROOT/Cargo.toml"
  -p tearleads-fuzz
  -s "$FUZZ_SANITIZER"
)
if [ -n "$FUZZ_TOOLCHAIN" ]; then
  COMMON_FLAGS+=(--toolchain "$FUZZ_TOOLCHAIN")
fi
if [ -n "$FUZZ_TARGET_DIR" ]; then
  COMMON_FLAGS+=(--target-dir "$FUZZ_TARGET_DIR")
fi

TARGETS_FILE="$WORK_DIR/targets.txt"
if [ -n "$FUZZ_TARGETS" ]; then
  for target in $FUZZ_TARGETS; do
    printf '%s\n' "$target"
  done > "$TARGETS_FILE"
elif [ "$FUZZ_SCOPE" = "seeded" ]; then
  cut -f1 "$SEED_MANIFEST" > "$TARGETS_FILE"
elif [ "$FUZZ_SCOPE" = "all" ]; then
  LIST_OUTPUT="$WORK_DIR/bolero-list.out"
  cargo-bolero list "${COMMON_FLAGS[@]}" > "$LIST_OUTPUT"
  bun "$PKG_ROOT/scripts/libfuzzerCorpus.ts" targets "$LIST_OUTPUT" "$TARGETS_FILE"
else
  echo "error: unsupported FUZZ_SCOPE '$FUZZ_SCOPE' (expected 'all' or 'seeded')" >&2
  exit 1
fi

lookup_seed_corpus() {
  local want="$1"
  local t c n
  while IFS=$'\t' read -r t c n; do
    if [ "$t" = "$want" ]; then
      printf '%s\t%s\n' "$c" "$n"
      return 0
    fi
  done < "$SEED_MANIFEST"
  return 1
}

total=0
passed=0
failed=0
failed_targets=()
target_idx=0

while IFS= read -r target; do
  [ -n "$target" ] || continue
  total=$((total + 1))
  target_idx=$((target_idx + 1))
  safe_target="$(printf '%s' "$target" | tr -c 'A-Za-z0-9._-' '_')"
  crash_dir="$CRASH_BASE/$safe_target"
  mkdir -p "$crash_dir"

  seed_count=0
  if match="$(lookup_seed_corpus "$target")"; then
    corpus_dir="${match%%$'\t'*}"
    seed_count="${match##*$'\t'}"
  else
    corpus_dir="$WORK_DIR/corpus-$target_idx"
    mkdir -p "$corpus_dir"
  fi
  if [ -n "$FUZZ_CORPUS_DIR" ]; then
    kept_dir="$FUZZ_CORPUS_DIR/$safe_target"
    mkdir -p "$kept_dir"
    cp -R "$corpus_dir/." "$kept_dir/"
    corpus_dir="$kept_dir"
  fi
  corpus_count="$(find "$corpus_dir" -type f | wc -l | tr -d ' ')"

  echo "=== [${total}] libFuzzer: ${target} (budget=${FUZZ_TIME}, seeds=${seed_count}, corpus=${corpus_count}) ==="
  if cargo-bolero test \
    "${COMMON_FLAGS[@]}" \
    --engine libfuzzer \
    -T "$FUZZ_TIME" \
    --corpus-dir "$corpus_dir" \
    --crashes-dir "$crash_dir" \
    "$target" \
    "$@"; then
    if [ -n "$(find "$crash_dir" -mindepth 1 -print -quit)" ]; then
      echo "FAIL: ${target} produced crash artifacts in ${crash_dir}" >&2
      failed=$((failed + 1))
      failed_targets+=("$target")
    else
      rmdir "$crash_dir" 2>/dev/null || true
      passed=$((passed + 1))
    fi
  else
    echo "FAIL: ${target} exited non-zero under libFuzzer" >&2
    failed=$((failed + 1))
    failed_targets+=("$target")
  fi
done < "$TARGETS_FILE"

if [ -n "$FUZZ_CORPUS_DIR" ]; then
  echo "libFuzzer corpus: $(find "$FUZZ_CORPUS_DIR" -type f | wc -l | tr -d ' ') inputs kept in ${FUZZ_CORPUS_DIR}"
fi
echo "libFuzzer summary: passed=${passed} failed=${failed} total=${total} budget=${FUZZ_TIME}"
if [ "$failed" -gt 0 ]; then
  echo "Failed libFuzzer targets:" >&2
  for t in "${failed_targets[@]}"; do
    echo "  - $t" >&2
  done
  exit 1
fi
