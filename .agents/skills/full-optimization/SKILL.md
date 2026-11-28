---
name: full-optimization
description: Run a self-contained, end-to-end greenfield Tearleads optimization and bug-scrub pass — auto-discovering open issues, running combined database and protocol efficiency audits, rolling over structured performance epochs, and shipping verified PRs across API Postgres, client SQLite, sync protocol, realtime hub, and multi-party bob-and-alice scenarios.
---

# Full Optimization Pass

Coordinate a complete, repeatable, multi-PR greenfield optimization and
bug-scrubbing cycle across Tearleads (`packages/api`, `packages/api-shared`,
`packages/api-client`, `packages/validators`, `packages/client-sdk`,
`packages/sqlite-worker`, `packages/app`, `packages/bob-and-alice`,
`packages/performance`, and `formal/`).

This is the top-level rollup skill. Unlike the read-only
`database-efficiency-audit` and `protocol-efficiency-audit` skills (which
discover and rank proposals without editing code), `full-optimization`
automatically discovers open candidate issues, orchestrates those audits on a
shared baseline when needed, rolls the structured performance ledger to a new
epoch, and executes the full measure-implement-verify-ship-record loop across
as many focused PRs as required until the queue is closed.

Keep byte-identical copies of this skill under
`.agents/skills/full-optimization/SKILL.md` and
`.claude/skills/full-optimization/SKILL.md`.

## Invocation Modes

- **Default (no extra scope)**: auto-discover open bug/efficiency/sync/DB
  issues, scan `packages/bob-and-alice` for `test.failing` specs, run the
  combined efficiency audits (`database-efficiency-audit` +
  `protocol-efficiency-audit`), roll over to a new epoch when the latest epoch
  already has a `final` snapshot, and ship fixes/optimizations until closed.
- **Explicit issue list**: work the requested issues directly; still inspect
  overlapping open issues and run combined efficiency audits unless the user
  explicitly scopes audits out.
- **`skip-audits`**: skip Phase 0 audit execution and work strictly from open
  GitHub issues, `test.failing` scenarios, and static `perf:inventory` leads.
- **`new-epoch` / `continue-epoch`**: force starting `epoch-<N+1>` or
  appending to the latest active `epoch-<N>` explicitly.

## Core Rules

1. **Preserve capabilities and security guarantees.** Every guarantee in
   `docs/security-guarantees/`, `docs/protocol-specification/`, and
   `docs/limits.md` stays intact. Any security or convergence test added for a
   fix MUST be proven to fail with the fix reverted before trusting it.
2. **Greenfield first, append-only migration hygiene.** No backward-compatibility
   shims for obsolete client data when a database reset is authorized. Keep
   `packages/api-shared/drizzle/` append-only per `bun run lint:api-migrations`,
   and remove temporary `scripts/checks/openApiCompatibilityErrors.ignore`
   entries immediately once the default branch contains the new contract.
3. **Measure every step in the structured epoch ledger.** Record a clean
   baseline before edits and a checkpoint after every optimization PR via
   `bun run perf:epoch record` so longitudinal improvements, regressions,
   cross-epoch drift, and cross-dimension tradeoffs (for example, trading
   client SQLite work for fewer API statements or hub CPU for wire bytes) stay
   visible under `packages/performance/results/epoch-<N>/`.
4. **Ratchet ceilings when headroom opens — with CI runner safety.** Never
   leave permanent slack in request-volume canary budgets, statement-budget
   tests, or `docs/sync/request-budgets.md`, while preserving documented race
   headroom where slower Linux CI runners can reorder concurrent startup tasks.
5. **Rebuild `@tearleads/client-sdk` before trusting API or app tests.** API
   tests resolve `@tearleads/client-sdk` from `dist` without a stale-dist guard.
6. **Ship small, reviewable PRs through `ship-pr`.** Each PR owns one coherent
   bug or optimization slice, passes independent review, CI, squash-merge,
   post-merge checkout `reset`, and base-health verification. File deferred
   bugs via `open-issue` rather than leaving undocumented notes.

## Phase 0: Auto-Discover Open Work & Run Combined Audits

On clean `main` (check `bun run agent-tool repo base-health` first):

1. **Inspect the active ledger and choose the target epoch.**
   - Read `packages/performance/results/README.md` and the latest
     `packages/performance/results/epoch-<N>/manifest.json`.
   - If the latest epoch already ends with a `final` snapshot (or the user
     asked for `new-epoch`), start a fresh pass with `--epoch <N+1>` on the
     baseline `perf:epoch record` call. Subsequent `perf:epoch` calls default
     to the highest existing epoch automatically.
   - If resuming an in-progress pass (no `final` snapshot yet, or
     `continue-epoch`), continue recording into `epoch-<N>`.
2. **Auto-discover open candidate issues and failing specs.**
   - Query open GitHub issues:
     `gh issue list --state open --limit 100 --json number,title,labels,updatedAt,body`
   - Filter and classify candidates spanning correctness, overlap, Loro, sync,
     realtime, database, client SQLite, wire compactness, or prior efficiency
     audits (`bug`, `efficiency`, `overlap`, `loro`, `performance`, or matching
     subsystems). Respect any user exclusions.
   - Scan `packages/bob-and-alice` for `test.failing` or skipped convergence
     scenarios (`rg "test\.(failing|skip)" packages/bob-and-alice`).
   - Check whether an open efficiency-audit issue already covers current `main`
     (same commit or no substantive DB/protocol/SDK changes since its audited
     SHA).
3. **Run the combined efficiency audits automatically** (unless `skip-audits`
   was requested or a current audit already covers `main`):
   - Follow `docs/developer/audits/combined-efficiency-audits.md` so both audits
     share one heavy baseline and reconcile cross-layer hand-offs without double
     counting:
     1. Build runtime artifacts once
        (`bun run agent:run --label build -- bun run build:runtime`) and
        capture the shared baseline on clean `main`:
        - `bun run perf:canaries --statements --param-hash --client-statements --payload-audit`
        - `bun run perf:inventory --canaries <canaries.json>`
     2. Run `database-efficiency-audit` (`full`, `draft-only`, adding
        `no-planetscale` unless PlanetScale access is configured and requested)
        and `protocol-efficiency-audit` (`full`, `draft-only`) against the
        shared baseline captures.
     3. Freeze both audit drafts and run each skill's
        `reconcile <other-audit-snapshot>` batch so cross-layer leads follow
        the hand-off rule and `overlap`, `shrinks`, `order`, and `conflict`
        interactions are captured.
     4. Publish one unified efficiency-audit GitHub issue when authorized (or
        keep the ranked `D*`/`P*` proposals attached to the pass plan if the
        user requested no new tracking issue) so each optimization PR links
        cleanly to its tracked source issue.
   - If open issues or proposed changes alter trust boundaries, verification,
     or signing invariants, also consult `protocol-security-audit` before
     implementing those slices.

## Phase 1: Establish the Epoch Baseline

On clean `main` (reusing Phase 0's `perf:canaries` and `perf:inventory` JSON
reports whenever they were captured on the exact same clean `HEAD`):

1. Ensure runtime artifacts are built
   (`bun run agent:run --label build -- bun run build:runtime`).
2. Ensure local scratch PostgreSQL databases exist (`tearleads_plans_probe`,
   `tearleads_reload_probe`, `tearleads_realtime_probe`,
   `tearleads_rotations_probe`, `tearleads_baselines_probe`).
3. Capture the remaining baseline suites sequentially (avoid concurrent heavy
   runs that skew timings and lock-hold peaks):
   - Canaries (`perf:canaries` with `--statements --param-hash
     --client-statements --payload-audit`) — reuse Phase 0 output if on same
     clean `HEAD`.
   - Inventory (`perf:inventory --canaries <canaries.json>`) — reuse Phase 0
     output if on same clean `HEAD`.
   - Postgres generic plans (concatenate canary `*.statements.jsonl` captures
     and run `perf:plans --capture <combined.jsonl> --limit 25` against
     `tearleads_plans_probe`).
   - Multi-party scenarios (`perf:scenarios` on the core `bob-and-alice` set
     with `--statements --param-hash --client-statements --payload-audit`).
   - Scaled probes: `perf:reload`, `perf:realtime`, `perf:rotations`,
     `perf:baselines`, plus `perf:realtime-contention` (and local `workerd`)
     when hub contention or CPU/memory limits are in scope.
4. Record the baseline snapshot into the target epoch ledger:

   ```sh
   bun run perf:epoch record \
     --epoch <N> \
     --id 000-baseline \
     --kind baseline \
     --label "Clean main baseline" \
     --issues <comma-separated-issue-numbers> \
     --canaries <canaries.json> \
     --inventory <inventory.json> \
     --plans <plans.json> \
     --scenarios <scenarios.json> \
     --reload <reload.json> \
     --realtime <realtime.json> \
     --rotations <rotations.json> \
     --baselines <baselines.json>
   ```

5. If starting a new epoch (`N > 2`), inspect drift since the prior pass:
   `bun run perf:epoch analyze --from-epoch <N-1> --to-epoch <N> --to 000-baseline`
   and flag any regressions introduced on `main` between passes at the top of
   the queue.

## Phase 2: Triage & Order the Work Queue

Merge auto-discovered open GitHub issues, `test.failing` `bob-and-alice`
scenarios, and reconciled `D*`/`P*` audit proposals into one dependency-ordered
queue (honoring the combined audit's `overlap`, `shrinks`, `order`, and
`conflict` notes so overlapping savings are not double-counted):

1. **Correctness & liveness bugs first** (especially `test.failing`
   `bob-and-alice` canaries, startup/realtime races, or regressions caught by
   the cross-epoch check).
2. **Database & schema hygiene** (triggers, migration guards, parent/document
   lane batching, query-plan sorts/materializations, duplicate indexes).
3. **Scaling architecture** (subtree-root realtime interest, bounded hub
   authorization, multi-segment streaming).
4. **High-impact compactness passes**:
   - API transaction-scoped pure-read elimination (verified-history and
     locked-container-row reuse under `READ COMMITTED`, validated with
     `bun run test:postgres-concurrency`).
   - Wire compactness and policy re-read reduction (`x-known-manifests`, KEK
     level/content-key/directory citations, local history reuse, org-policy
     epoch memoization).
   - Client SQLite chatter and mutation-lock reduction (immutable trust-pin
     memos, batched checkpoint reads, worker batching, trimmed tx wrappers).
5. **Cleanup & ceiling ratcheting last** (retire confirmed unread OpenAPI 2xx
   fields, tighten canary ceilings, refresh `docs/sync/request-budgets.md`).

## Phase 3: Execute Each Slice (Iterate & Ship)

For each planned PR:

1. Create a conforming branch from live `main`:
   `bun run agent-tool branch create <type/slug> --base main --remote origin`.
2. Implement the fix/optimization cleanly:
   - Keep source files under 500 lines / 20 KB (`lint:source-shape`), explicit
     state machines tagged with `status`, and new API/SDK/app files registered
     in `scripts/architecture/subsystems.ts`.
   - Update TLA+ specifications (`formal/`), abstraction maps
     (`bun run lint:formal-maps`), and negative controls whenever protocol,
     realtime, or convergence assumptions change; verify with
     `bun run check:protocol-models` and `bun run check:protocol-negative-controls`.
   - Enhance `packages/bob-and-alice` scenarios and `packages/performance`
     probes when existing fixtures do not exercise the targeted failure or scale
     axis.
3. Validate before review:
   - Rebuild SDK (`bun run --filter='@tearleads/client-sdk' build`), then run
     targeted `bun run check:package <workspace>` suites.
   - Run `bun tsc --build --pretty false`, `bun run lint:architecture`,
     `bun run check:fast`, and `bun run test:postgres-concurrency` (whenever
     API transactions, locks, triggers, or isolation-sensitive reads change).
4. Measure the checkpoint and inspect tradeoffs:
   - Re-run the affected measurement suite (`perf:canaries`, `perf:inventory`,
     `perf:plans`, `perf:scenarios`, and any touched scaling probe).
   - Record the checkpoint with `bun run perf:epoch record --id <seq-slug> ...`
     and inspect `bun run perf:epoch analyze --from <prev> --to <curr>`.
   - Format `packages/performance/results/epoch-<N>/` with Biome and stage
     `packages/performance/results/README.md` alongside the snapshot files.
   - Review every row under **Regressions** and **Tradeoffs Detected**. Either
     eliminate an unintended regression or document the explicit tradeoff in
     `--notes` and the PR body.
5. Ship via `ship-pr`:
   - **Review**: follow `cross-agent-review` — prefer a peer external reviewer
     CLI (`agy`, `codex`, `claude`, or `opencode`) via
     `agent-tool review <harness>`, reporting any CLI fallback. If all external
     reviewer CLIs are unavailable or out of credits, ask the user before using
     an authorized fallback self-review in an isolated read-only review pass
     until clean on the exact pushed SHA, and clearly disclose it in the PR
     body as a fallback self-review rather than an external independent review.
   - Repair any `BLOCKER`/`MAJOR` findings, re-review on the repaired commit,
     push with `agent-tool branch push <sha> --remote origin`, open the PR
     referencing `Fixes #<issue>` when completely resolved, wait for CI,
     squash-merge via `node_modules/.bin/agent-tool pr merge '' "<sha>" main`,
     clean up with `reset` + `sh scripts/git/install-hooks.sh`, and confirm
     `main` base health is green.

## Phase 4: Final Epoch Sweep & Closeout

After the last optimization PR merges:

1. Run the complete 8-suite measurement sweep on clean `main` (`canaries`,
   `inventory`, `plans`, `scenarios`, `reload`, `realtime`, `rotations`,
   `baselines`) and record the `--kind final` snapshot via `perf:epoch record`.
2. Inspect `bun run perf:epoch analyze --from 000-baseline --to <final>` (and
   `bun run perf:epoch analyze --from-epoch <N-1> --to-epoch <N>` when `N > 2`)
   and confirm `packages/performance/results/epoch-<N>/TRENDS.md` and
   `packages/performance/results/README.md` reflect cumulative improvements,
   regressions, and tradeoffs.
3. Verify every targeted, discovered, and audit-created GitHub issue is
   `CLOSED`, file deferred bugs via `open-issue`, append the pass's lessons
   learned to both byte-identical copies of this skill, and run
   `bun run agent-tool teardown`.

## Lessons Learned (Epoch 2 Pass 1)

1. **Separate write-planning vs. read-path policy warmers.** Using
   `preferLocalCurrent: true` on read-only paths (document pulls with
   `pendingUpdates.length === 0`, projection hydration, verification warmers)
   safely eliminates redundant `GET /principals/organization/:id/policy` and
   `GET /principals/history` reads, whereas write-planning paths (share, move,
   create, link/unlink, write-bearing syncs, standalone ancestor rekeys) must
   keep fresh online policy checks so compare-and-swap mutations never fail
   with unhandled `409 principal_policy_stale` or stale pre-flight `403`s.
2. **Restrict cross-statement SQLite read caches to cross-tab-safe immutable or
   content-addressed tables.** Web runtimes share one SQLite handle across tabs
   and multi-adapter callers; never cache mutable security anchors
   (`principal_policy_checkpoints`, `access_manifest_checkpoints`,
   `document_discovery_sequence`) or mutable recovery state across statements.
   Positive-only caching of immutable/content-addressed tables
   (`trusted_user_identity_pins` with provenance-upgrade misses and
   `assertCurrent` checked before caching, `principal_history_entries` and
   `principal_history_nodes` re-verified against `indexRootHash`, and
   `organization_founders`) plus fresh-read warm-prefix write skipping captures
   the vast majority of client SQLite savings (`-40%` statements, `-71%`
   `BEGIN`/`COMMIT` controls) with zero cross-tab staleness risk.
3. **Track full SQL statement syntax on `createExecSql` handles.** Any
   connection-scoped SQLite cache must activate only for `createExecSql`-tracked
   handles (bypassing untracked raw test adapters), strip `--` / `/*...*/`
   comments, split multi-statement batches outside quoted strings/identifiers,
   track `SAVEPOINT`/`RELEASE`/`ROLLBACK TO` stacks alongside `BEGIN`/`COMMIT`,
   allowlist read-only `PRAGMA`s (excluding `=` and non-query argument forms),
   and conservatively invalidate on any DML after `CREATE TRIGGER`.
4. **History-invariant KEK digests beat non-lineage citation widening.**
   Hashing KEK levels independently of `containerManifestHistory` lets authored
   KEK levels match wire stubs and adopt updated history without refetching,
   without breaking pending-move citation contracts.
5. **Verify PostgreSQL generic plans on scaled data, not PGlite.** PGlite hides
   PostgreSQL generic-plan `Sort` and `Materialize` nodes; run `perf:plans`
   against local PostgreSQL 17 with `EXPLAIN (ANALYZE, BUFFERS)` and verify
   `test:postgres-concurrency` whenever API transaction caching or read-only
   pull locking changes.
6. **Rebuild `@tearleads/client-sdk` directly after test-only mtime changes.**
   `bun run build:runtime` can hit Turbo's content cache while leaving `dist`
   mtime older than edited `packages/client-sdk/src/*.test.ts` files, tripping
   the `packages/app` stale-dist preload; run
   `bun run --filter='@tearleads/client-sdk' build` before app tests and canary
   runs.
7. **Always format `packages/performance/results/` after `perf:epoch record` and
   stage `packages/performance/results/README.md`.** `perf:epoch record` updates
   the snapshot, `manifest.json`, `TRENDS.md`, and `results/README.md`; run
   `bun x biome format --write packages/performance/results/epoch-<N>/` before
   committing so pre-commit hooks stay clean.
8. **Preserve concurrent startup race headroom when ratcheting restart budgets.**
   Faster local machines can consistently beat UI-vs-probe races (for example,
   Explorer opening after the initial document probe settles in
   `PaneRestartRequestVolume`), while slower Linux CI runners routinely hit the
   concurrent ordering (`+1` `POST /containers/documents/query`). Tighten policy,
   history, and projection slack aggressively, but retain documented race
   headroom where startup concurrency allows both orderings.
