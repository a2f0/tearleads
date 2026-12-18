---
name: full-optimization
description: Run a self-contained, end-to-end greenfield Tearleads optimization and bug-scrub pass — auto-discovering open issues, running combined database and protocol efficiency audits, rolling over structured performance epochs, and shipping verified PRs across API Postgres, client SQLite, sync protocol, realtime hub, and multi-party bob-and-alice scenarios.
---

# Full Optimization Pass

Coordinate a complete, repeatable, multi-PR greenfield optimization and
bug-scrubbing cycle across Tearleads (`packages/api`, `packages/api-shared`,
`packages/api-client`, `packages/validators`, `packages/client-sdk`,
`packages/core`, `packages/sqlite-worker`, `packages/app`,
`packages/bob-and-alice`, `packages/performance`, `packages/metrics`, and
`formal/`).

This is the top-level rollup skill. Unlike the read-only
`database-efficiency-audit` and `protocol-efficiency-audit` skills (which
discover and rank proposals without editing code), `full-optimization`
automatically discovers open candidate issues, orchestrates those audits on a
shared baseline when needed, rolls the structured performance ledger to a new
epoch, and executes the full measure-implement-verify-ship-record loop across
as many focused PRs as required until the queue is closed.

Keep byte-identical copies of this skill and its references
([`references/lessons.md`](references/lessons.md) and
[`references/implementer-brief.md`](references/implementer-brief.md)) under
`.agents/skills/full-optimization/` and `.claude/skills/full-optimization/`.
Read the lessons from earlier passes before Phase 0; they record the traps
each pass found.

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
   `docs/limits-hard.md` stays intact. Any security or convergence test added
   for a fix MUST be proven to fail with the fix reverted before trusting it.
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
   visible under `packages/performance/results/epoch-<N>/`. Record architectural
   rulings, capability trades, and declined or refuted proposals alongside them
   in `packages/performance/decisions/`.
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

On clean `main` (check `bun run agent-tool repo base-health` first, then
`mise exec -- bun install --frozen-lockfile`: a pin that moved on `main`
since the checkout last installed fails `check:fast` late, at
`agents:check`):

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
        capture the shared baseline on clean `main` with the Phase 1 sweep
        (`bun run perf:sweep`), whose canary, inventory, and plan reports
        both audits read.
     2. Run `database-efficiency-audit` (`full`, `draft-only`, adding
        `no-planetscale` unless PlanetScale access is configured and requested)
        and `protocol-efficiency-audit` (`full`, `draft-only`) against the
        shared baseline captures.
        A pass that also ships bounds them: read the baseline first (drift
        since the last epoch, routes by bytes, statements by count), give
        each audit the three slices that hold the most, and mark the report
        `Partial` with the slices left. Run the auditors from one detached
        clone at the audited revision, outside the working checkout, which
        the orchestrator keeps for measuring and shipping. Launch each
        implementer (Phase 3) as its audit report lands; do not wait for the
        last auditor.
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
   - When `@tearleads/core`, `@tearleads/crypto`, or native CLI persistence is
     in scope (or WASM gzip headroom is tight), also consult
     `rust-core-optimization` and capture Rust/WASM/FFI baselines
     (`bun run perf:wasm-size`, `bun run perf:rust-native`, and
     `bun run perf:rust-core -- --ffi-profile --native`).

## Phase 1: Establish the Epoch Baseline

On clean `main` (a sweep Phase 0 already ran on the exact same clean `HEAD`
is the baseline; do not run it twice):

1. Ensure runtime artifacts are built
   (`bun run agent:run --label build -- bun run build:runtime`).
2. Ensure a local PostgreSQL server accepts `postgres://$USER@localhost:5432`.
   The sweep drops and creates each probe's scratch database itself
   (`tearleads_plans_probe`, `tearleads_reload_probe`,
   `tearleads_realtime_probe`, `tearleads_rotations_probe`,
   `tearleads_baselines_probe`, `tearleads_hydration_probe`), so no probe
   starts from rows an earlier sweep left under an older schema.
3. Run the [measurement sweep](../../../packages/performance/measurement-sweep.md)
   on an otherwise idle machine: `bun run perf:sweep`. It runs the nine
   suites one at a time with the arguments every snapshot uses (canaries,
   inventory, plans, the eleven core scenarios, and the reload, realtime,
   rotations, baselines, and hydration probes), gives each probe its own
   scratch database, and saves `sweep-<run>.json`. Rerun a failed suite with
   `--suite <name>` and pass its report to the record by flag. Never
   assemble the suites by hand: a `DATABASE_URL` exported for one probe
   leaks into the canaries and scenarios, and probe sizes that differ from
   the last snapshot cannot be compared with it. A suite that fails on
   clean `main` is the first item of the queue, and usually a probe that
   went stale against a feature, not a product defect: compare how the probe
   hosts the SDK (sign-in, `view.updateRuntime` on every runtime change)
   with how the app's provider does. Repair it in its own PR before the
   baseline: `perf:epoch record` refuses reports from two revisions, so a
   baseline cannot mix a sweep on `main` with a rerun on the repair's merge.
   Timing rows mean something
   only between sweeps run on an idle machine; say so in `--notes` when one
   was not. Run `perf:realtime-contention` (and local `workerd`) separately
   when hub contention or CPU/memory limits are in scope, and pass larger
   `--folders` or `--documents-per-folder` to `perf:hydration` separately when
   exploring cold-hydration scale axes beyond the sweep's 54-folder baseline.
4. Record the baseline snapshot into the target epoch ledger (including
   `--agent` and `--effort` for the active agent/model and effort level):

   ```sh
   bun run perf:epoch record --epoch <N> --id 000-baseline --kind baseline \
     --label "Clean main baseline" --agent "<agent>" --effort "<effort>" \
     --issues <comma-separated-issue-numbers> \
     --sweep .test_files/performance/sweep-<run>.json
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
     memos, batched checkpoint reads, worker batching, trimmed tx wrappers,
     and native `tearleads-sqlite` row-mode / FFI efficiency).
   - Rust/WASM/native core efficiency (`rust-core-optimization`: WASM gzip
     headroom and cold-init latency, `tearleads-bench` heap/peak-memory churn,
     and JS/Protobuf FFI wrapper overhead).
5. **Cleanup & ceiling ratcheting last** (retire confirmed unread OpenAPI 2xx
   fields, tighten canary ceilings, refresh `docs/sync/request-budgets.md`).

## Phase 3: Execute Each Slice (Iterate & Ship)

Implement slices in parallel and ship them one at a time. One implementer
agent per slice works in its own standalone clone
(`~/github/tearleads-epoch<N>-<x>`, installed and built once) and delivers a
local, unpushed branch of one signed commit per proposal. Give every
implementer the shared [implementer brief](references/implementer-brief.md)
and a prompt that adds its clone, a branch name the pre-commit hook accepts
(`perf/<slug>`), its proposals in the order to attempt them, the proof
expected, and the files the other implementers hold. Its first task is to
verify the audit's premises: an implementer that drops what does not hold, or
refutes a proposal with a probe, has done its job. Every PR edits the ledger,
so the orchestrator ships serially, and overlaps the work it can:

- While PR `n` is on CI, stack slice `n+1` on its branch locally, sweep it,
  record its checkpoint, and get a first review against PR `n`'s head, so a
  finding is repaired before the slice's turn.
- When PR `n` merges, build slice `n+1`'s branch on fresh `main` by
  cherry-picking its commits and its ledger commit (the tree is the one that
  was measured), and review that head: `review carry` cannot cross the
  squash, because the ledger files conflict by construction. Say in the
  checkpoint's note that it was measured before the squash.
- Send a review finding back to the agent that wrote the code as one more
  commit when it needs knowledge of the slice (which invariants every honest
  input satisfies); repair a local one yourself.

For each planned PR:

1. Create a conforming branch from live `main`:
   `bun run agent-tool branch create <type/slug> --base main --remote origin`.
2. Implement the fix/optimization cleanly:
   - Keep source files under 500 lines / 20 KB (`lint:source-shape`), explicit
     state machines tagged with `status`, and new API/SDK/app files registered
     in `scripts/architecture/subsystems.ts`.
   - Update TLA+ specifications (`formal/tla/`), abstraction maps
     (`bun run lint:formal-maps`), and negative controls whenever protocol,
     realtime, or convergence assumptions change; verify with
     `bun run check:protocol-models` and `bun run check:protocol-negative-controls`.
   - Enhance `packages/bob-and-alice` scenarios and `packages/performance`
     probes when existing fixtures do not exercise the targeted failure or scale
     axis.
   - Keep the
     [database schema reference](../../../docs/developer/static-analysis.md#database-schema-reference)
     current in the same PR whenever a slice adds, drops, renames, or retypes a
     table, column, or index under `packages/api-shared/src/schema`,
     `packages/loro/src/server/schema.ts`, or
     `packages/client-sdk/src/data/sqlite`: give every new column a note
     (`Columns:` item or property comment), rewrite the table comment when its
     purpose or invariants move, and keep its `Indexes:` items naming keys the
     table declares, deleting the item for a dropped index and adding one,
     with the query it serves, for a new index. A slice that only moves a
     query onto another index still rewrites the item whose stated use moved.
     Then run `bun run generate:database-reference` and commit
     `generated/database/postgres.json` and `generated/database/sqlite.json`
     with the schema change.
3. Validate before review:
   - Rebuild SDK (`bun run --filter='@tearleads/client-sdk' build`), then run
     targeted `bun run check:package <workspace>` suites.
   - Run `bun tsc --build --pretty false`, `bun run lint:architecture`,
     `bun run check:fast`, and `bun run test:postgres-concurrency` (whenever
     API transactions, locks, triggers, or isolation-sensitive reads change).
   - After any schema or schema-comment edit, `bun run lint:database-reference`
     (also in `check:fast`) must pass: it fails on a stale reference, a column
     without a note, and an `Indexes:` item that names no declared key.
4. Measure the checkpoint and inspect tradeoffs:
   - Re-run the whole sweep (`bun run perf:sweep`): a snapshot holds all
     nine suites, and a slice often moves a suite it was not aimed at.
   - Record the checkpoint with the active agent and effort level (use
     `perf:epoch annotate` later if attribution must be updated), then inspect
     `bun run perf:epoch analyze --from <prev> --to <curr>`:

     ```sh
     bun run perf:epoch record --id <seq-slug> --label '<text>' \
       --agent '<agent>' --effort '<effort>' --sweep <manifest>
     ```

   - Format `packages/performance/results/epoch-<N>/` with Biome and stage
     `packages/performance/results/README.md` alongside the snapshot files.
   - Verify the metrics site renders the new checkpoint cleanly
     (`bun run agent:run --label metrics-build -- bun run build:metrics` and
     `bun run agent-tool bun test --log -- --cwd packages/metrics src scripts`;
     `packages/metrics` reads `packages/performance/results/` directly at build
     time and `packages/metrics/src/epochs.test.ts` enforces descriptor parity,
     so update `packages/metrics/src/epochDescriptors.ts`,
     `probeMetricSpecs.ts`, `epochMetricHelpers.ts`, and `epochPairPickers.ts`
     whenever a scorecard metric, threshold, or snapshot shape changes).
   - Review every row under **Regressions** and **Tradeoffs Detected**. Either
     eliminate an unintended regression or document the explicit tradeoff in
     the checkpoint's note and the PR body. A sweep taken while implementers
     build is loaded: batched pulls arrive as single syncs (about 1% more
     scenario requests) and the canaries take another ordering form (two
     requests and about 25 KB apart). Before believing a row a slice cannot
     have moved, rerun that suite alone (`bun run perf:sweep --suite <name>`)
     or run it on unmodified `main` in a spare clone under the same load, and
     compare ordering-sensitive rows with the idle baseline, not with a
     checkpoint taken under another load. Write the note once the analysis
     has been read:
     `bun run perf:epoch annotate --id <seq-slug> --notes '<text>'`.
   - Set the previous checkpoint's pull request number, which did not exist
     when it was recorded:
     `bun run perf:epoch annotate --id <prev-seq-slug> --pr <number>`.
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
     clean up with `reset` + `sh scripts/git/install-hooks.sh` (which also
     prunes any ephemeral `~/github/tearleads-issue<N>` clone or linked
     worktree dedicated to that PR when `reset`'s safety gates pass, leaving
     standing, numbered, and pre-existing checkouts intact; a pass's
     `~/github/tearleads-epoch<N>-<x>` implementer clones serve several
     slices and stay until Phase 4), and confirm `main` base health is
     green.
   - **Publish the schema reference**: when the merged PR changed
     `generated/database/*.json` and deployment is authorized, deploy the
     production website from the clean, reset `main` with
     `scripts/deploy/deployProductionWebsite.sh --skip-terraform` (through
     `agent:run`), then load
     `https://tearleads.com/docs/database/<postgres|sqlite>/<table>/` for each
     changed table and confirm it shows the new columns, notes, and
     indexes. Without deployment authorization, list the unpublished tables
     in the final report.

## Phase 4: Final Epoch Sweep & Closeout

After the last optimization PR merges:

0. Ship the closing ratchet as its own PR before the final sweep, which
   counts ceilings that sit above their measurement. Give it to an
   implementer with the method in the Epoch 3 lessons: each canary file at
   least 40 times (15 idle, 15 beside four `yes` processes, 10 beside
   sixteen), each ceiling lowered only to the highest count seen, every
   request a comment or `docs/sync/request-budgets.md` names for an ordering
   kept, byte ceilings sized for the orderings the count budget allows, and
   the statement budgets on both dialects. Start it as soon as the last
   slice's branch exists; it loads the machine, so the final sweep waits for
   it.
1. Run the complete sweep on clean `main` (`bun run perf:sweep`) and record
   the `--kind final` snapshot via
   `perf:epoch record --agent '<agent>' --effort '<effort>' --sweep <manifest>`.
2. Inspect `bun run perf:epoch analyze --from 000-baseline --to <final>` (and
   `bun run perf:epoch analyze --from-epoch <N-1> --to-epoch <N>` when `N > 2`)
   and confirm `packages/performance/results/epoch-<N>/TRENDS.md` and
   `packages/performance/results/README.md` reflect cumulative improvements,
   regressions, and tradeoffs.
3. Set the pull request number of every checkpoint that lacks one
   (`bun run perf:epoch annotate --id <seq-slug> --pr <number>`), and check
   that the Checkpoints table of `TRENDS.md` shows a number on every
   `checkpoint` row. The final snapshot's own number does not exist until
   the closeout PR opens: leave it, or set it in the next ledger PR.
4. Verify every targeted, discovered, and audit-created GitHub issue is
   `CLOSED`. File deferred bugs via `open-issue` when the user has asked for
   issues; otherwise list them in the final snapshot's `--notes` and in the
   final report. Prune any remaining ephemeral `~/github/tearleads-issue<N>`
   or `~/github/tearleads-epoch<N>-<x>` clones (the audit clone included)
   and linked worktrees created by this session for the pass once
   shipping succeeds (following `reset` safety gates; preserve and report any
   pre-existing clones, and leave standing and numbered checkouts intact).
   Append the pass's lessons learned to both byte-identical copies of
   [`references/lessons.md`](references/lessons.md), and run
   `bun run agent-tool teardown`.
5. Refresh the metrics site inputs, verify its build, and deploy when
   authorized:
   - While `HEAD` points to a merged `main` commit (never an unmerged branch
     SHA):
     - If the pass changed `@tearleads/core` or `@tearleads/crypto`, rebuild
       `@tearleads/core` and record a new Rust/WASM checkpoint in
       `packages/performance/results/rust-core/benchmarks.json` with
       `bun run perf:rust-core -- --record` (passing `--id`, `--label`, and
       `--pr`).
     - Run `bun run agent:run --label metrics-lines -- bun run metrics:lines`
       to update `packages/metrics/data/codebaseLines.json` and the API surface
       history in `packages/metrics/data/apiSurface.json` (pass `--pr <number>`
       with `--agent '<agent>' --effort '<effort>'` only for cleanup passes this
       pass completed).
     - Run `bun run agent:run --label metrics-build -- bun run build:metrics`
       and
       `bun run agent-tool bun test --log -- --cwd packages/metrics src scripts`.
   - After the closeout PR merges onto `main` and the checkout is reset to clean
     `main`, publish the updated metrics dashboard when deployment is authorized
     with `scripts/deploy/deployStagingMetrics.sh --skip-terraform` and/or
     `scripts/deploy/deployProductionMetrics.sh --skip-terraform`
     (`metrics.tearleads.com`; refresh the external reviews summary via matrix's
     `bun run reviews:report` first or pass `--without-reviews`), and verify the
     live site serves the new epoch and Rust/WASM checkpoints.
   - Confirm the live schema reference matches `main`: when any pass PR
     changed `generated/database/*.json` after the last website deploy, deploy it
     as in Phase 3 step 5 and spot-check the changed tables' pages.
6. Show the user the result in the final report, not only the PR list: the
   path to `packages/performance/results/epoch-<N>/TRENDS.md`, the rows of
   its cumulative scorecard that moved from the baseline to the final
   snapshot, and which per-step regressions were load or an ordering and
   not a change. Say which checkpoint revisions are branch commits that a
   squash merge left out of `main`'s history.
