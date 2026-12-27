# shellcheck shell=sh
# The check list behind check:fast, which CI's Lint job runs. The caller
# sources stepTimings.sh and starts its timer so each check keeps its own row
# in the timing summary. The push gate runs a static subset, declared in
# agent-tool.json's pushGate section.

# The two pure TLC passes read only formal models and repository scripts, never
# build output, and are the slowest fast checks. CI runs them in a job of their
# own and calls defer_model_checks to skip them here.
defer_model_checks() {
  fast_checks_defer_models=1
}

run_model_check_inline() {
  [ -z "${fast_checks_defer_models:-}" ] || return 0
  step_timings_run "$1" bun run "check:$1"
}

# The soft-reset fixtures start hundreds of processes and take a third of Lint.
# CI runs them in `Build and test`, which has room, and skips them here.
defer_soft_reset_tests() {
  fast_checks_defer_soft_reset=1
}

run_soft_reset_tests_inline() {
  [ -z "${fast_checks_defer_soft_reset:-}" ] || return 0
  step_timings_run soft-reset-tests bun run test:soft-reset
}

fast_checks_cleanup() {
  for fast_checks_entry in ${fast_checks_active:-}; do
    fast_checks_pid=${fast_checks_entry%%:*}
    kill -TERM "$fast_checks_pid" 2>/dev/null || :
  done
  for fast_checks_entry in ${fast_checks_active:-}; do
    fast_checks_pid=${fast_checks_entry%%:*}
    wait "$fast_checks_pid" 2>/dev/null || :
  done
  fast_checks_active=""
  if [ -n "${fast_checks_tmp:-}" ] && [ -d "$fast_checks_tmp" ]; then
    rm -rf "$fast_checks_tmp"
  fi
  fast_checks_tmp=""
}

fast_checks_validate_jobs() {
  fast_checks_jobs=${CI_FAST_CHECKS_JOBS:-1}
  case "$fast_checks_jobs" in
    '' | *[!0-9]* | 0*)
      echo "CI_FAST_CHECKS_JOBS must be a positive integer." >&2
      return 1
      ;;
  esac
}

fast_checks_init_pool() {
  fast_checks_active=""
  fast_checks_seq=0
  fast_checks_failed=0
  fast_checks_tmp=""
  if [ "$fast_checks_jobs" -gt 1 ]; then
    fast_checks_tmp=$(mktemp -d "${TMPDIR:-/tmp}/fast-checks.XXXXXX")
    trap 'fast_checks_cleanup' EXIT
    trap 'fast_checks_cleanup; trap - HUP; exit 129' HUP
    trap 'fast_checks_cleanup; trap - INT; exit 130' INT
    trap 'fast_checks_cleanup; trap - TERM; exit 143' TERM
  fi
}

fast_checks_flush() {
  fast_checks_id=$1
  fast_checks_label=$2
  fast_checks_wait_rc=$3
  fast_checks_rc=$fast_checks_wait_rc
  fast_checks_elapsed=0
  if [ -f "$fast_checks_tmp/$fast_checks_id.done" ]; then
    read -r fast_checks_rc fast_checks_elapsed <"$fast_checks_tmp/$fast_checks_id.done"
  fi
  echo "--- [$fast_checks_label] $(cat "$fast_checks_tmp/$fast_checks_id.cmd") ---"
  cat "$fast_checks_tmp/$fast_checks_id.log"
  step_timings_record "$fast_checks_label" "$fast_checks_elapsed"
  if [ "$fast_checks_rc" -eq 0 ]; then
    echo "[$fast_checks_label] done in $(step_timings_duration "$fast_checks_elapsed")."
  else
    echo "[$fast_checks_label] failed (exit $fast_checks_rc) in $(step_timings_duration "$fast_checks_elapsed")." >&2
    if [ "$fast_checks_failed" -eq 0 ]; then
      fast_checks_failed=$fast_checks_rc
    fi
  fi
  echo ""
}

fast_checks_reap() {
  fast_checks_wait_all=${1:-0}
  while [ -n "$fast_checks_active" ]; do
    fast_checks_next=""
    fast_checks_reaped=0
    for fast_checks_entry in $fast_checks_active; do
      fast_checks_pid=${fast_checks_entry%%:*}
      fast_checks_rest=${fast_checks_entry#*:}
      fast_checks_id=${fast_checks_rest%%:*}
      fast_checks_label=${fast_checks_rest#*:}
      if [ -f "$fast_checks_tmp/$fast_checks_id.done" ] || ! kill -0 "$fast_checks_pid" 2>/dev/null; then
        if wait "$fast_checks_pid" 2>/dev/null; then
          fast_checks_wait_rc=0
        else
          fast_checks_wait_rc=$?
        fi
        fast_checks_flush "$fast_checks_id" "$fast_checks_label" "$fast_checks_wait_rc"
        fast_checks_reaped=1
      else
        fast_checks_next="$fast_checks_next $fast_checks_entry"
      fi
    done
    fast_checks_active=${fast_checks_next# }
    if [ "$fast_checks_wait_all" -eq 0 ]; then
      fast_checks_count=0
      for _ in $fast_checks_active; do
        fast_checks_count=$((fast_checks_count + 1))
      done
      [ "$fast_checks_count" -lt "$fast_checks_jobs" ] && break
    fi
    [ "$fast_checks_reaped" -eq 1 ] || sleep 0.1
  done
}

fast_checks_run() {
  if [ "$fast_checks_jobs" -eq 1 ]; then
    step_timings_run "$@"
    return
  fi
  [ "$fast_checks_failed" -eq 0 ] || return 0
  fast_checks_reap 0
  [ "$fast_checks_failed" -eq 0 ] || return 0
  fast_checks_seq=$((fast_checks_seq + 1))
  fast_checks_id=$fast_checks_seq
  fast_checks_label=$1
  shift
  printf '%s\n' "$*" >"$fast_checks_tmp/$fast_checks_id.cmd"
  fast_checks_log="$fast_checks_tmp/$fast_checks_id.log"
  fast_checks_done="$fast_checks_tmp/$fast_checks_id.done"
  (
    trap - EXIT
    fast_checks_child=""
    trap '[ -n "$fast_checks_child" ] && kill -TERM "$fast_checks_child" 2>/dev/null || :; [ -n "$fast_checks_child" ] && wait "$fast_checks_child" 2>/dev/null || :; exit 143' HUP INT TERM
    fast_checks_t0=$(step_timings_now)
    "$@" >"$fast_checks_log" 2>&1 &
    fast_checks_child=$!
    if wait "$fast_checks_child"; then
      fast_checks_rc=0
    else
      fast_checks_rc=$?
    fi
    fast_checks_elapsed=$(($(step_timings_now) - fast_checks_t0))
    printf '%s %s\n' "$fast_checks_rc" "$fast_checks_elapsed" >"$fast_checks_done.tmp"
    mv "$fast_checks_done.tmp" "$fast_checks_done"
    exit "$fast_checks_rc"
  ) &
  fast_checks_active="${fast_checks_active:+$fast_checks_active }$!:$fast_checks_id:$fast_checks_label"
}

fast_checks_finish_pool() {
  [ "$fast_checks_jobs" -gt 1 ] || return 0
  fast_checks_reap 1
  fast_checks_status=$fast_checks_failed
  fast_checks_cleanup
  trap - EXIT HUP INT TERM
  return "$fast_checks_status"
}

run_fast_checks() {
  fast_checks_validate_jobs

  # Phase 1: generators and builds that write ignored workspace outputs read by
  # downstream static checks (devkit config, bundled icons, client-sdk dist in
  # test:biome:promises, and tsconfig.tools.tsbuildinfo).
  step_timings_run devkit bun run --cwd packages/app-electrobun prepare:devkit
  step_timings_run bundled-icons bun run generate:icons
  step_timings_run biome bun run lint:biome
  step_timings_run typecheck-tools bun run typecheck:tools

  # Phase 2: read-only static checks and temp-dir fixtures, ordered longest
  # first so slow checks never start near the end of a parallel run.
  fast_checks_init_pool
  fast_checks_run static-analysis bun run test:static-analysis
  fast_checks_run architecture bun run lint:architecture
  fast_checks_run formal-maps bun run lint:formal-maps
  fast_checks_run duplication bun run lint:duplication
  fast_checks_run no-brick-projection bun run check:no-brick-projection
  fast_checks_run shellcheck bun run lint:scripts
  fast_checks_run protocol-model-tests bun run test:protocol-models
  fast_checks_run protocol-projection bun run check:protocol-projection
  fast_checks_run protocol-conformance bun run test:protocol-conformance
  fast_checks_run knip bun run lint:knip:all
  fast_checks_run markdown bun run lint:markdown
  fast_checks_run knip-production bun run lint:knip:production
  fast_checks_run architecture-tests bun run test:architecture
  fast_checks_run package-assertions bun run lint:package-assertions
  fast_checks_run openapi bun run lint:openapi
  fast_checks_run ruby bun run lint:ruby
  fast_checks_run clone-setup-tests bun run test:clone-setup
  fast_checks_run knip-tests bun run test:knip:production
  fast_checks_run python-usage bun run lint:python-usage
  fast_checks_run source-shape-worktree bun run lint:source-shape
  fast_checks_run openapi-compatibility bun run lint:openapi:compatibility
  fast_checks_run openapi-tests bun run test:openapi:compatibility
  fast_checks_run infrastructure-parity bun run lint:infrastructure-parity
  fast_checks_run npm-publish-tests bun run test:npm-publish
  fast_checks_run doc-links bun run lint:doc-links
  fast_checks_run canonical-ordering bun run lint:canonical-ordering
  fast_checks_run file-names bun run lint:files
  fast_checks_run skill-placeholders bun run lint:skill-placeholders
  fast_checks_run postgres-tests bun run lint:postgres-tests
  fast_checks_run agent-skills bun run agents:check
  fast_checks_run api-migrations bun run lint:api-migrations
  fast_checks_run database-reference bun run lint:database-reference
  fast_checks_run database-reference-tests bun run test:database-reference
  fast_checks_run binary-files-worktree bun run lint:binary-files
  fast_checks_run timing-tests bun run test:step-timings
  fast_checks_run screenshots-store-tests bun run test:screenshots-store
  fast_checks_run dev-script-tests bun run test:dev-scripts
  fast_checks_run install-tests bun run test:install-dependencies
  fast_checks_run docs-diagrams bun run lint:diagrams
  fast_checks_finish_pool

  # Phase 3: heavy inline-only checks (deferred to dedicated jobs on CI) stay
  # sequential so TLC JVM heap budgets and soft-reset process pools never
  # contend with each other.
  run_model_check_inline protocol-models
  run_model_check_inline protocol-negative-controls
  run_soft_reset_tests_inline
}
