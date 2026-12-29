# Full Optimization Lessons

Lessons each `full-optimization` pass recorded, oldest first. Append a pass's
lessons here, in both byte-identical copies, as Phase 4 says.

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
3. **Track full SQL statement syntax on
   [`createExecSql`](../../../../packages/client-sdk/src/data/sqlite/sqlExec.ts)
   handles.** Any connection-scoped SQLite cache must activate only for
   `createExecSql`-tracked handles (bypassing untracked raw test adapters),
   strip `--` / `/*...*/` comments, split multi-statement batches outside quoted
   strings/identifiers, track `SAVEPOINT`/`RELEASE`/`ROLLBACK TO` stacks
   alongside `BEGIN`/`COMMIT`, allowlist read-only `PRAGMA`s (excluding `=` and
   non-query argument forms), and conservatively invalidate on any DML after
   `CREATE TRIGGER`.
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
   headroom where startup concurrency allows both orderings. The example is
   historical: the Rust engine has no launch probe, so that file now pins its
   document listings exactly. Do not put the slack back.

## Lessons Learned (Epoch 3 Pass 1)

1. **Bound the audits to where the baseline holds the mass, and say so.** Two
   `full` audits are nineteen slices with follow-up and closing waves. A pass
   that also ships cannot afford that. Read the baseline sweep first (top API
   routes by statements, top client statements, bytes per route, drift since
   the last epoch), audit the three slices per audit that hold the most, mark
   the report `Partial`, and list the unaudited slices so the next pass
   starts there. Six auditors found thirty proposals in under half an hour.
2. **Publishing the audit needs the user's word.** `agent-tool issue open`
   refuses an issue the user did not ask for, and invoking this skill is not
   that. Draft the unified report in a directory beside the two audits' own
   (this pass used `~/.claude/audits/tearleads-shared/<sha>/unified/`), tell
   the user where it is, and carry each proposal's summary in its PR body until
   they answer.
3. **Run implementers in idle clones and keep measurement, review, and
   shipping in one place.** One agent per slice in a standalone clone
   (`~/github/tearleads-issue<N>`, reused within a pass after a fetch and
   fast-forward) delivers a local, unpushed branch of one commit per proposal.
   The orchestrator cherry-picks it onto fresh `main`, sweeps, records the
   checkpoint, reviews, and ships, one PR at a time, because every PR edits
   the same ledger files. Review findings go back to the agent that wrote
   the code as one more commit. Fetch the agent's branch again before
   cherry-picking a repair: a missing object fails a multi-commit
   cherry-pick without applying any of it. Once their PRs merge and the pass
   closes out, prune ephemeral `~/github/tearleads-issue<N>` clones created
   for the session's pass (following the `ship-pr` and `reset` safety gates;
   preserve and report any pre-existing clones) while leaving standing
   `~/github/tearleads` and numbered `~/github/tearleads<N>` checkouts intact.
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
   so `codebaseLines.json` and `apiSurface.json` never record a pre-squash
   branch SHA, then deploy `metrics.tearleads.com` after the closeout PR merges
   onto `main`.

## Lessons Learned (Epoch 5 Pass 1)

1. **A probe that fails is the first queue item, and usually a stale probe.**
   The baseline sweep could not finish: five probes failed on scratch
   databases that still held the last epoch's rows (a required-column
   migration cannot apply to them), and the reload probe failed twice more
   against device chains. Neither reload failure was a product defect. The
   simulated peer reused the first device's session and so never enrolled a
   device key; and the probe bound its view to the runtime at fixed points,
   while a reloaded device reads its keys from its database afterwards. When
   a probe's writes never reach the server and the SDK logs no error, compare
   how the probe binds `view.updateRuntime` with how the app's provider does
   it before suspecting the product. Repair the probe in its own PR first:
   `perf:epoch record` refuses reports from two revisions, so the baseline
   cannot mix a sweep on `main` with a probe rerun on the repair's merge.
2. **Refresh dependencies before Phase 0.** `main` had moved the
   `agent-tool` pin and `node_modules` had not followed, so `check:fast`
   failed at `agents:check` twenty minutes in. Run
   `mise exec -- bun install --frozen-lockfile` after every fetch of `main`.
3. **Launch implementers as each audit report lands, and make their first
   task verification.** Six auditors took ten to sixteen minutes; four
   implementers in their own clones took about ninety. An implementer that
   starts by checking the audit's premises drops what does not hold before it
   costs a review: this pass's implementers left out changed-id indexing
   (several writers emit no event), a held key-epoch row (organization purge
   deletes them), the unlocked intent read (an enqueue is three statements),
   and refuted a "double read" outright with a stack probe (the two reads had
   different issuers). Tell each implementer which files the others hold.
4. **Name the branch for the hook.** The pre-commit hook lints the branch
   name. Give an implementer a conforming name (`perf/<slug>`); every agent
   told to use `agent/<slug>` had to rename before its first commit.
5. **Shipping is serial and is the bottleneck; overlap the sweep with the
   previous PR's CI.** Every PR edits the ledger, so PRs ship one at a time.
   While PR `n` is on CI, stack slice `n+1` on its branch locally, sweep it,
   and record its checkpoint; when PR `n` merges, cherry-pick the slice's
   commits and its ledger commit onto fresh `main` (the tree is the same) and
   send that to review. The checkpoint's revision is then a local commit the
   squash leaves out: say so in its note.
6. **Batched pulls split into single syncs under load.** With implementers
   building, the scenarios measured about 1% more HTTP requests and 0.6% more
   API statements on a change that touches neither (36 more single syncs, 16
   fewer `pulls/query`). Before believing a request or statement regression
   from a loaded sweep, run that suite on unmodified `main` in a spare clone
   under the same load: it measured the same. Compare ordering-sensitive rows
   with the idle baseline, not with a checkpoint taken under a different
   load.
7. **A reviewer that repeats a class of finding is pointing at the design.**
   Two review rounds each found a stale reuse of counts read at the start of
   an index pass. The second asked where the function is entered: only when
   there is something to index, so the reuse saved nothing. When a repair
   narrows a shortcut, check whether the shortcut still earns anything.
8. **A set read keyed by what the database returns must be looked up the
   same way.** A `uuid` column returns lower case; a request may spell an id
   in upper case. Where a miss falls back to the single read it only costs a
   statement; where the map's answer is final it changes behavior.
9. **An additive response shape is not always possible.** Citing a held
   content-key bundle needs the response to say "held", and the OpenAPI gate
   refuses both a union in place of the bundle and a new `anyOf` member. A
   proposal that changes what a response may omit needs its gate check at
   audit time, before an implementer builds the validators.
10. **Read the canary report's per-phase rows, not sums over them.** Phases
    overlap (a phase and its `test total`), so summing a route over phases
    double-counts: 887,940 B over 29 container projection requests was
    580,847 B over 20.
11. **`test:postgres-concurrency` needs a user in its URL.** Run it with
    `DATABASE_URL="postgres://$USER@localhost:5432/tearleads_concurrency_test"`;
    the lane's default URL names none and four routing tests fail on it. It
    uses one database, so concurrent implementers take a lock.
12. **Check a CI diagnosis against the jobs that passed.** A Web E2E shard
    failed at "Install Playwright browsers" twice in one pass, both times on
    the newer runner image, and the first write-up blamed the image. Other
    shards on the same image version had read the apt mirror list and
    passed. Before writing a cause into a comment or a PR body, list the
    passing jobs of the same run by image version and by the log line the
    theory depends on; when the cause is unknown, say so and harden the step
    against the symptom.
13. **A doc every slice appends to reaches its size budget on the last one.**
    `docs/sync/request-budgets.md` passed its 40,000-byte source-shape budget
    when the sixth slice stacked on the fifth, and the push gate refused it
    after review. Check the budget of shared docs when a slice is stacked
    (`bun run lint:source-shape -- --range <base>..<head>`), and split by
    topic into a sibling directory with the old heading left as a pointer, so
    inbound anchors hold.
14. **Rebuild the SDK when the checkout changes slices.** Switching between
    a stack whose SDK has a new method and a branch without it leaves `dist`
    from the other one: `tsc` then reports the app calling a method that
    does not exist, or passes against one that should not. Run
    `bun run build:runtime` after every checkout that changes SDK source.
15. **The ratchet finds what the slices could not.** 360 sampling runs
    lowered ceilings no slice owned (a rotation preflight removed three
    weeks earlier still had two requests of headroom on unlink), made every
    API statement budget exact on both dialects, and raised one ceiling: a
    new response field had eaten a documented byte margin. It also found a
    fixture whose request count falls under load with no comment to explain
    it; that one stays for an owner, with its distribution in the PR.
16. **The pass recovers avoidable cost, not the features' cost.** Against
    Epoch 4's final snapshot the baseline had 26 rows regressed and the
    final has 22: signed device chains and content-key bundles are bytes
    the protocol now carries on purpose. Say in the final report which
    drift was a necessary cost, so the next pass does not chase it.
