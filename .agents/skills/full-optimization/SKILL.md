---
name: full-optimization
description: Run a self-contained, end-to-end greenfield Tearleads optimization and bug-scrub pass — auto-discovering open issues, running combined database and protocol efficiency audits, rolling over structured performance epochs, and shipping verified PRs across API Postgres, client SQLite, sync protocol, realtime hub, and multi-party bob-and-alice scenarios.
---

# Full Optimization Pass

Coordinate a complete, repeatable, multi-PR greenfield optimization and
bug-scrubbing cycle across Tearleads (`packages/api`, `packages/api-shared`,
`packages/api-client`, `packages/validators`, `packages/client-sdk`,
`packages/sqlite-worker`, `packages/app`, `packages/bob-and-alice`,
`packages/performance`, `packages/metrics`, and `formal/`).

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
        capture the shared baseline on clean `main` with the Phase 1 sweep
        (`bun run perf:sweep`), whose canary, inventory, and plan reports
        both audits read.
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

On clean `main` (a sweep Phase 0 already ran on the exact same clean `HEAD`
is the baseline; do not run it twice):

1. Ensure runtime artifacts are built
   (`bun run agent:run --label build -- bun run build:runtime`).
2. Ensure local scratch PostgreSQL databases exist (`tearleads_plans_probe`,
   `tearleads_reload_probe`, `tearleads_realtime_probe`,
   `tearleads_rotations_probe`, `tearleads_baselines_probe`,
   `tearleads_hydration_probe`).
3. Run the [measurement sweep](../../../packages/performance/measurement-sweep.md)
   on an otherwise idle machine: `bun run perf:sweep`. It runs the nine
   suites one at a time with the arguments every snapshot uses (canaries,
   inventory, plans, the twelve core scenarios, and the reload, realtime,
   rotations, baselines, and hydration probes), gives each probe its own
   scratch database, and saves `sweep-<run>.json`. Rerun a failed suite with
   `--suite <name>` and pass its report to the record by flag. Never
   assemble the suites by hand: a `DATABASE_URL` exported for one probe
   leaks into the canaries and scenarios, and probe sizes that differ from
   the last snapshot cannot be compared with it. Timing rows mean something
   only between sweeps run on an idle machine; say so in `--notes` when one
   was not. Run `perf:realtime-contention` (and local `workerd`) separately
   when hub contention or CPU/memory limits are in scope, and pass larger
   `--folders` or `--documents-per-folder` to `perf:hydration` separately when
   exploring cold-hydration scale axes beyond the sweep's 54-folder baseline.
4. Record the baseline snapshot into the target epoch ledger (including
   `--agent` and `--effort` for the active agent/model and effort level):

   ```sh
   bun run perf:epoch record \
     --epoch <N> \
     --id 000-baseline \
     --kind baseline \
     --label "Clean main baseline" \
     --agent "<agent>" \
     --effort "<effort>" \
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
   - Re-run the whole sweep (`bun run perf:sweep`): a snapshot holds all
     nine suites, and a slice often moves a suite it was not aimed at.
   - Record the checkpoint with `bun run perf:epoch record --id <seq-slug>`
     `--label '<text>' --agent '<agent>' --effort '<effort>' --sweep <manifest>`
     and inspect `bun run perf:epoch analyze --from <prev> --to <curr>`.
     (Use `bun run perf:epoch annotate --id <seq-slug> --agent '<agent>'`
     `--effort '<effort>'` if attribution needs to be added or updated after
     recording.)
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
     the checkpoint's note and the PR body. Write the note once the analysis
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
     clean up with `reset` + `sh scripts/git/install-hooks.sh`, and confirm
     `main` base health is green.

## Phase 4: Final Epoch Sweep & Closeout

After the last optimization PR merges:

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
   final report. Append the pass's lessons learned to both byte-identical
   copies of this skill, and run `bun run agent-tool teardown`.
5. Refresh the metrics site inputs, verify its build, and deploy when
   authorized:
   - While `HEAD` points to a merged `main` commit (before creating closeout
     branch commits, or after temporarily switching to `main` so
     `git log --first-parent HEAD` never records an unmerged branch SHA), run
     `bun run agent:run --label metrics-lines -- bun run metrics:lines` with
     `--agent '<agent>' --effort '<effort>'` to append newly merged commit days
     and attribute any newly recorded cleanup passes in
     `packages/metrics/data/codebaseLines.json`, then run
     `bun run agent:run --label metrics-build -- bun run build:metrics` and
     `bun run agent-tool bun test --log -- --cwd packages/metrics src scripts`.
   - After the closeout PR merges onto `main` and the checkout is reset to
     clean `main`, publish the updated metrics dashboard when deployment is
     authorized with `scripts/deploy/deployStagingMetrics.sh` and/or
     `scripts/deploy/deployProductionMetrics.sh` (`metrics.tearleads.com`), and
     verify the live site serves the new epoch snapshot.
6. Show the user the result in the final report, not only the PR list: the
   path to `packages/performance/results/epoch-<N>/TRENDS.md`, the rows of
   its cumulative scorecard that moved from the baseline to the final
   snapshot, and which per-step regressions were load or an ordering and
   not a change. Say which checkpoint revisions are branch commits that a
   squash merge left out of `main`'s history.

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

## Lessons Learned (Epoch 3 Pass 1)

1. **Bound the audits to where the baseline holds the mass, and say so.** Two
   `full` audits are nineteen slices with follow-up and closing waves. A pass
   that also ships cannot afford that. Read the baseline sweep first (top API
   routes by statements, top client statements, bytes per route, drift since
   the last epoch), audit the three slices per audit that hold the most, mark
   the report `Partial`, and list the unaudited slices so the next pass
   starts there. Six auditors found thirty proposals in under half an hour.
2. **Publishing the audit needs the user's word.** `open-issue` refuses an
   issue the user did not ask for, and invoking this skill is not that. Draft
   the unified report in a directory beside the two audits' own (this pass
   used `~/.claude/audits/tearleads-shared/<sha>/unified/`), tell the user
   where it is, and carry each proposal's summary in its PR body until they
   answer.
3. **Run implementers in idle clones and keep measurement, review, and
   shipping in one place.** One agent per slice in a standalone clone
   (`~/github/tearleads-issue<N>`, reused after a fetch and fast-forward)
   delivers a local, unpushed branch of one commit per proposal. The
   orchestrator cherry-picks it onto fresh `main`, sweeps, records the
   checkpoint, reviews, and ships, one PR at a time, because every PR edits
   the same ledger files. Review findings go back to the agent that wrote
   the code as one more commit. Fetch the agent's branch again before
   cherry-picking a repair: a missing object fails a multi-commit
   cherry-pick without applying any of it.
4. **Statement counts cannot see an over-fetch; the byte rows can.** A memo
   that answered every in-transaction signer read from a five-column identity
   row saved seven statements per registration and added a public key to
   every write transaction's signer check. No count moved. The realtime
   probe's `bytesReturned` did, by 2,318 bytes for the same ten statements.
   Read the PostgreSQL byte rows (hub authorization, settled reload,
   fresh-reader rotation) at every checkpoint, and when a change widens a
   select, ask who else reads through it.
5. **Timing rows need an idle machine on both sides.** Total client SQLite
   duration moved 29% and the longest lock hold 148% between two sweeps of
   one revision when other suites were running. Sweep the baseline and the
   final on an idle machine, hold implementers until a checkpoint sweep is
   done when you can, and say in `--notes` when a sweep was not idle. Counts
   are unaffected beyond their noise thresholds.
6. **A reload probe must launch the way the app launches.** `perf:reload`
   restored the session before opening the device-first view, never armed
   the initial document probe, and reported one request where the app makes
   two. The largest protocol saving of the pass (heads-only probe rows, 71 KB
   to 24 KB at 100 documents) was invisible until the probe ran. When a
   canary and a scaled probe disagree about a request count, the probe is
   missing a step.
7. **Screen plans from raw statements.** Normalized SQL collapses a
   `values` row of placeholders and joins a `--` comment to the next line, so
   the plan screen skipped three of the top twenty-five statements for a
   whole epoch and reported fewer sorts than there were. A plan on an empty
   scratch table is a lead: rerun with `--disable-seqscan`, then confirm on
   scaled data before proposing a shape.
8. **Leave out the reduction whose argument does not close.** Each slice
   dropped proposals the audit had ranked: skipping a mutation that samples
   a pause under the lock, one set read that would have compared later
   principals against an older read, a wider select on a hot path. Say in
   the PR body what was left out and why; the count it would have saved is
   not worth a guarantee nobody can state.
9. **Size a new ceiling for the orderings CI produces.** A byte ceiling
   fitted to the common ordering fails on the runner that takes the other
   one. Add the measured size of each request the count budget still allows,
   and run the canary file ten times before trusting it.
10. **A row that held for three checkpoints and then moved can still be an
    ordering.** The bootstrap canary's document queries measured the same
    bytes at the baseline and two checkpoints, then 171 B more sent and 639 B
    fewer returned after an API-only change. Five runs on one revision gave
    both forms, three and two times. Before calling a byte or count move real
    or noise, run that canary alone with `--samples 5` and say in `--notes`
    which it was. The final sweep flagged the fresh-reader rotation's
    PostgreSQL bytes the same way: four runs of one revision split two and
    two on one more policy read, a 0.32% step over a 0.1% threshold. Rerun
    the one suite (`bun run perf:sweep --suite rotations`) before believing
    a regression. When a row takes a known ordering step, compare it only
    between runs of the same ordering (the byte row's `pickPair` skips a
    pair one request apart, and a request row shows the ordering)
    in preference to a threshold wide enough to hide a real over-fetch. The
    PostgreSQL concurrency lane needs the same care:
    at a load average near 30 it had 22 timeouts and no assertion failure,
    and passed on the rerun.
11. **Ratchet a request ceiling from a distribution, under real load.** Each
    phase ran 40 times before a ceiling moved: 15 with no added load, 15
    beside four `yes` processes, and 10 beside sixteen. Four barely slowed a
    twelve-core machine; sixteen doubled test time and reached the orderings
    a CI runner produces. Lower a ceiling to the highest count seen, keep a
    request that a document or the test's comment names for an ordering even
    when no run took it, and when a comment describes a request no run sent,
    trace whether its code path was removed before setting the route to zero.
    An exact ceiling's first Linux run is its PR's CI: a failure there means
    the route needs its request back with the ordering written down.
12. **Sweep after the ratchet PR, not beside it.** The inventory suite
    counts canary ceilings that sit above their measurement, so a closing
    sweep taken while the ratchet PR is on CI records the slack the PR
    removes. An idle sweep takes about ten minutes; wait for the merge. A
    clean idle clone at `main` is a fine place to run it while the working
    checkout holds the closeout branch.
13. **Check where a branch command left you.** `agent-tool branch create`
    fails when a local branch of that name exists and leaves the checkout on
    `main`; cherry-picks that follow land there. `repo context --fetch` does
    not move `origin/main`, so `git fetch origin main` before comparing or
    resetting against it.

## Lessons Learned (Epoch 4 Pass 1)

1. **Coalesce async SQLite-gated requests by holding a batch slot before the
   local read.** Microtask coalescers miss parallel workers whose requests
   stagger behind serialized `sqlite-worker` reads (`prepareDocumentSyncPlan`,
   destination verification). Calling `holdDocumentPullBatchSlot()` before the
   local SQLite read and counting `inFlightBatchedEntries` inside a state
   machine (`SlotGatedBatchFlusher`) lets waves of 32 concurrent workers flush
   immediately once the last held slot drains without arbitrary timer delays.
2. **Elide large PostgreSQL columns by SHA-256 digest instead of skipping live
   MVCC reads.** Caching decrypted `PrincipalHistoryProgress` or policy
   artifacts across transactions risks missing cross-isolate updates or failing
   tamper-detection negative controls. Passing a bounded `ByteBudgetCache`
   SHA-256 digest into SQL (`CASE WHEN encode(sha256(...), 'hex') = known THEN
   NULL ELSE col END`) cut cold-pull PostgreSQL bytes by `76.7%` (`31.21 MB ->
   7.27 MB`) while keeping live row-existence and hash verification on every
   read.
3. **Skip empty leaf crawls on initial hydration, not on reconnect, and leave
   skipped leaves unmarked.** Computing `hasChildContainers` (`EXISTS` joined
   to `access_manifest_heads` and `access_manifests` so unheaded rows never
   mask empty leaves) lets cold and cache-first crawls skip empty leaf
   `parent-lanes/query` round trips. Leaving `container_sync_watermarks`
   unmarked (`checkRecord === null`) for skipped leaves ensures post-ack
   `reconnect` and explicit parent-lane crawls still list them and record real
   server checks.
4. **Pipeline metadata pulls across crawl batches while deferring stale-root
   adoption to crawl completion.** Firing `scheduleSync()` after multi-folder
   crawl batches overlaps metadata decryption with deeper parent-lane rounds,
   provided `matchesListedState` fingerprints only structural container fields
   (ignoring decrypted `name`/`icon`/`metadataUpdates`) and
   `deferredStaleRootRecovery` stays scoped to the active crawl's state so
   normal crawls never block document moves or priming.
5. **Keep `packages/metrics` descriptors in lockstep and collect line counts on
   a merged `main` commit.** `packages/metrics` reads
   `packages/performance/results/` directly and tests descriptor parity against
   `packages/performance/src/epoch/`. Run `bun run metrics:lines` while `HEAD`
   points to a merged `main` commit (before creating closeout branch commits)
   so `codebaseLines.json` never records a pre-squash branch SHA, then deploy
   `metrics.tearleads.com` after the closeout PR merges onto `main`.
