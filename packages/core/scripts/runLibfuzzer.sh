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

cd "$PKG_ROOT"

if ! command -v cargo-bolero >/dev/null 2>&1; then
  cat >&2 <<EOF
error: cargo-bolero is not installed on PATH.
Install the pinned Bolero runner (${BOLERO_VERSION}) with:
  cargo install --locked --version ${BOLERO_VERSION} cargo-bolero
EOF
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required to hydrate ASCII .hex seed corpora" >&2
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
python3 - "$SEEDS_DIR" "$HYDRATED_DIR" "$SEED_MANIFEST" <<'PY'
import glob
import os
import sys

seeds_dir, out_dir, manifest_path = sys.argv[1], sys.argv[2], sys.argv[3]
entries = []

for path in sorted(glob.glob(os.path.join(seeds_dir, "*.hex"))):
    target = None
    seeds = []
    with open(path, "r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, 1):
            line = raw_line.strip()
            if not line:
                continue
            if target is None:
                if not line.startswith("# target:"):
                    raise SystemExit(
                        f"error: {path}:{line_no}: expected '# target: <module>::<test_fn>'"
                    )
                target = line[len("# target:") :].strip()
                if "::" not in target:
                    raise SystemExit(
                        f"error: {path}:{line_no}: invalid target path '{target}'"
                    )
                continue
            if line.startswith("#"):
                continue
            if line == "empty":
                seeds.append(b"")
            else:
                try:
                    seeds.append(bytes.fromhex(line))
                except ValueError as exc:
                    raise SystemExit(
                        f"error: {path}:{line_no}: invalid hex seed: {exc}"
                    ) from exc

    if not target or not seeds:
        raise SystemExit(f"error: {path}: missing target header or seeds")

    safe_name = os.path.splitext(os.path.basename(path))[0]
    corpus_dir = os.path.join(out_dir, safe_name)
    os.makedirs(corpus_dir, exist_ok=True)
    for idx, data in enumerate(seeds):
        with open(os.path.join(corpus_dir, f"seed-{idx:03d}"), "wb") as out:
            out.write(data)
    entries.append((target, corpus_dir, len(seeds)))

with open(manifest_path, "w", encoding="utf-8") as mf:
    for target, corpus_dir, count in entries:
        mf.write(f"{target}\t{corpus_dir}\t{count}\n")
PY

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
  python3 - "$LIST_OUTPUT" "$TARGETS_FILE" <<'PY'
import json
import sys

list_path, out_path = sys.argv[1], sys.argv[2]
targets = []
with open(list_path, "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.strip()
        if not line.startswith("{"):
            continue
        obj = json.loads(line)
        test_name = obj.get("test")
        if isinstance(test_name, str) and test_name:
            targets.append(test_name)

targets = sorted(set(targets))
if not targets:
    raise SystemExit("error: cargo-bolero list returned no targets for tearleads-fuzz")

with open(out_path, "w", encoding="utf-8") as out:
    for name in targets:
        out.write(name + "\n")
PY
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

  echo "=== [${total}] libFuzzer: ${target} (budget=${FUZZ_TIME}, seeds=${seed_count}) ==="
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

echo "libFuzzer summary: passed=${passed} failed=${failed} total=${total} budget=${FUZZ_TIME}"
if [ "$failed" -gt 0 ]; then
  echo "Failed libFuzzer targets:" >&2
  for t in "${failed_targets[@]}"; do
    echo "  - $t" >&2
  done
  exit 1
fi
