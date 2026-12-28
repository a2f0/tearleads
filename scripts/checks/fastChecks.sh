# shellcheck shell=sh
# The check list behind check:fast, which CI splits across Lint (workspace) and
# lint-static (static). The caller sources stepTimings.sh and starts its timer
# so each check keeps its own row in the timing summary. The push gate runs a
# static subset, declared in agent-tool.json's pushGate section.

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

# Workspace checks that generate or read ignored build/devkit outputs or rely
# on Node, Ruby, oasdiff, Java/TLC, or the prebuilt @tearleads/core WASM bundle.
run_fast_checks_workspace() {
  step_timings_run devkit bun run --cwd packages/app-electrobun prepare:devkit
  step_timings_run bundled-icons bun run generate:icons
  step_timings_run biome bun run lint:biome
  step_timings_run typecheck-tools bun run typecheck:tools
  step_timings_run knip bun run lint:knip:all
  step_timings_run knip-production bun run lint:knip:production
  step_timings_run knip-tests bun run test:knip:production
  step_timings_run file-names bun run lint:files
  step_timings_run skill-placeholders bun run lint:skill-placeholders
  step_timings_run python-usage bun run lint:python-usage
  step_timings_run package-assertions bun run lint:package-assertions
  step_timings_run canonical-ordering bun run lint:canonical-ordering
  step_timings_run icon-buttons bun run lint:icon-buttons
  step_timings_run postgres-tests bun run lint:postgres-tests
  step_timings_run agent-skills bun run agents:check
  step_timings_run source-shape-worktree bun run lint:source-shape
  step_timings_run binary-files-worktree bun run lint:binary-files
  step_timings_run openapi bun run lint:openapi
  step_timings_run openapi-compatibility bun run lint:openapi:compatibility
  step_timings_run openapi-tests bun run test:openapi:compatibility
  step_timings_run api-migrations bun run lint:api-migrations
  step_timings_run database-reference bun run lint:database-reference
  step_timings_run database-reference-tests bun run test:database-reference
  step_timings_run infrastructure-parity bun run lint:infrastructure-parity
  step_timings_run ruby bun run lint:ruby
  step_timings_run timing-tests bun run test:step-timings
  step_timings_run screenshots-store-tests bun run test:screenshots-store
  step_timings_run clone-setup-tests bun run test:clone-setup
  step_timings_run dev-script-tests bun run test:dev-scripts
  step_timings_run install-tests bun run test:install-dependencies
  step_timings_run npm-publish-tests bun run test:npm-publish
  step_timings_run architecture bun run lint:architecture
  step_timings_run architecture-tests bun run test:architecture
  step_timings_run docs-diagrams bun run lint:diagrams
  step_timings_run no-brick-projection bun run check:no-brick-projection
  step_timings_run member-identity-projection bun run check:member-identity-projection
  step_timings_run protocol-projection bun run check:protocol-projection
  step_timings_run protocol-conformance bun run test:protocol-conformance
}

# Source-only static-analysis, formal-map, duplication, ShellCheck, protocol
# harness, and docs checks. None reads core-wasm, devkit, Java, Node, Ruby, or
# oasdiff, so CI runs this part immediately at workflow start.
run_fast_checks_static() {
  step_timings_run static-analysis bun run test:static-analysis
  step_timings_run formal-maps bun run lint:formal-maps
  step_timings_run duplication bun run lint:duplication
  step_timings_run shellcheck bun run lint:scripts
  step_timings_run protocol-model-tests bun run test:protocol-models
  step_timings_run markdown bun run lint:markdown
  step_timings_run doc-links bun run lint:doc-links
}

run_fast_checks() {
  case "${CI_FAST_CHECKS_PART:-all}" in
    all)
      run_fast_checks_workspace
      run_fast_checks_static
      run_model_check_inline protocol-models
      run_model_check_inline protocol-negative-controls
      run_soft_reset_tests_inline
      ;;
    workspace)
      run_fast_checks_workspace
      ;;
    static)
      run_fast_checks_static
      run_model_check_inline protocol-models
      run_model_check_inline protocol-negative-controls
      run_soft_reset_tests_inline
      ;;
    *)
      echo "CI_FAST_CHECKS_PART must be 'all', 'workspace', or 'static'." >&2
      return 1
      ;;
  esac
}
