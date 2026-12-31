# Test optimization findings

The `optimize-tests` skill (in [`.agents/skills`](../../../.agents/skills/) for
Codex and [`.claude/skills`](../../../.claude/skills/) for Claude) ranks measured
test costs, preserves unique regressions, and requires a coverage map before
deleting a test. This page records what earlier passes learned: where the suites
spend their time, which techniques to reuse, and which approaches did not pay
off. Re-measure before acting on any of it.

## Where the time goes

CI runs the API, app, client SDK, bob-and-alice, and CLI suites in their own
`Test (...)` jobs; see [CI and merge requirements](../ci-merge-gate.md). The
bob-and-alice shards take the longest, about 160 to 180 s of cases for each of
their four workers across four shards, before the app with 165 s and the API
with 145 s for each of two.
SDK savings alone rarely shorten CI. The app suite runs its files in two workers,
each running one test at a time (`--max-concurrency=1`), so its case sums
approximate twice its elapsed time.
The API suite runs on PGlite (`API_DATABASE=memory`) in two workers; adding its
durations does not predict CI time saved.

Bun's case sums omit hooks and any case without a parsed duration, so they
identify leads, not elapsed time. The known expensive files are:

- **API**:
  [`src/workflows/documents/storedDocumentHistory.test.ts`](../../../packages/api/src/workflows/documents/storedDocumentHistory.test.ts)
  and
  [`src/workflows/containers/writerProjection/storedManifestHistory.test.ts`](../../../packages/api/src/workflows/containers/writerProjection/storedManifestHistory.test.ts)
  (4,098-entry signed histories),
  the container mutation route tests (`mutations.*.test.ts` in
  [`packages/api/src/routes/containers/`](../../../packages/api/src/routes/containers/)),
  [writer projections](../../glossary/sync.md#writer-projection), and
  rotation-carried [rekeys](../../glossary/keys.md#rekey).
- **Rust core / Client SDK**:
  [`step_machine_repair_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/step_machine_repair_tests.rs),
  [`admin_policy_history_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_history_tests.rs),
  and
  [`sync_document_ancestor_rekey_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_document_ancestor_rekey_tests.rs)
  (which replaced the retired TypeScript SDK suites
  `syncRepairLimits.test.ts`, `projectionAuthorityPageBudget.test.ts`, and
  `syncContainerRekeyPrefix.test.ts`).
- **App**: `IdentityAutopilot.unfinishedInstall` (90 s) and
  `IdentityAutopilot.unknownDevice` (60 s) under
  [`src/identity`](../../../packages/app/src/identity/),
  `NotesApp.arrivedNote` (69 s) and `NotesApp.blankNote` (48 s) under
  [`src/mini-apps/notes`](../../../packages/app/src/mini-apps/notes/), and the
  `DualPaneProvider.*.test.tsx` files under
  [`src/shell/pane/tests`](../../../packages/app/src/shell/pane/tests/), the
  slowest of which took 38 s until it was replaced by cheaper tests.

Some of that cost is deliberate:

- The 4,098-entry document and container histories exceed
  [4,096 entries](../../limits-hard.md#container-hierarchy) on purpose;
  shrinking them would drop the regression they guard. Building the signed
  history dominates their cost; verification is the smaller part.
- [`app_recovery_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_recovery_tests.rs)
  uploads 51 backspaces one at a time, because a batch of that size once broke a
  recovered device. The same edits took eight dual-pane cases over a minute, at
  roughly 100-200 ms an upload; the simulator runs them without the app, and
  [`DualPaneProvider.recoveredNoteEditing.test.tsx`](../../../packages/app/src/shell/pane/tests/DualPaneProvider.recoveredNoteEditing.test.tsx)
  keeps one case, with three backspaces.

## Techniques that work

- **Build immutable signed fixtures once.** Deep ancestor-rekey suites such as
  [`sync_document_ancestor_rekey_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_document_ancestor_rekey_tests.rs)
  and
  [`step_machine_repair_fixture.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/step_machine_repair_fixture.rs)
  reuse immutable signed ancestor graphs across test cases while opening a fresh
  database per case so no checkpoint or mutation response leaks between cases.
- **Thread acknowledged state through setup chains.**
  [`packages/api/src/routes/documents/deepAncestorRepairPrefix.test.ts`](../../../packages/api/src/routes/documents/deepAncestorRepairPrefix.test.ts)
  builds a `MAX_INLINE_CONTAINER_REKEYS + 2` descendant chain to exercise the
  [16-repair prefix boundary](../../limits-hard.md#container-keying), while the
  container mutation fixtures pass each child's manifest and key record into
  the next parent projection instead of refetching the growing parent path at
  every level.
- **Settle the app runtime in short `act` slices.** React holds commits
  scheduled inside an async `act` scope until the scope exits. A wait inside one
  long scope can therefore block the commit it waits for: Org Manager keeps its
  `mutating` flag, defers its own organization hint, leaves
  `organizationPending` true, and the wait runs to its 30 s timeout. A real
  browser commits immediately. `settleAppTestRuntimeInAct` in
  [`packages/app/test/helpers/appRuntimeIdle.tsx`](../../../packages/app/test/helpers/appRuntimeIdle.tsx)
  waits in slices of 250 ms, or twice the combined sync and API quiet windows
  when that is longer, and logs a timeout only for the final slice.
  `importPeerIntoRoster`, `addPeerToAdminsGroup`, and
  [`shareContainerWithGroup`](../../../packages/app/test/helpers/dual-pane/dualPaneSharingKit.tsx)
  use it and assert the result, so a stall fails at the step that caused it.
  `waitForLifecycleQuiet` waits for one 500 ms quiet span in slices of 50 ms,
  through `waitForAppTestRuntimeQuiet`, spanning the 250 ms bootstrap and
  provisioned-pull polls before request-count, request-volume, absence, or
  UI-stability assertions. `waitForLifecycleSettled` uses the same sliced wait
  with a 50 ms span for intermediate setup and teardown transitions whose next
  step awaits a positive condition; never use it before absence or stability
  checks. Other call sites wrap
  `waitForAppTestRuntimeToSettle` in one `act` scope; a stall there shows up as
  `App runtime settle timed out` in the app log.
- **Sign a single successor in-process.**
  [`test/helpers/principals/longPrincipalHistory.ts`](../../../packages/api/test/helpers/principals/longPrincipalHistory.ts)
  in the API signs one new [principal
  version](../../glossary/principals.md#principal-policy-state) in the test
  process and starts signing workers only for longer histories, including the
  opt-in [16,384-version
  regression](../../principals/principal-history-acceptance.md) in
  [`test/slow/principalHistoryAvailability.test.ts`](../../../packages/api/test/slow/principalHistoryAvailability.test.ts).
  Both paths call
  [`signPrincipalState`](../../../packages/crypto/src/principalState/principalState.ts),
  and signing does not populate verification caches.
- **Swap ML-DSA-87 for a stand-in while iterating.** Instrumented runs spent
  48% of the client SDK suite's CPU, 60% of the API suite's, and 17% of the
  app suite's in ML-DSA-87; signing alone took 258 of the SDK's 619 s. With
  `TEARLEADS_TEST_FAST_SIGNATURES=1`, the SDK, API, and app preloads first
  import
  [`fastSignatures.testFixtures.ts`](../../../packages/crypto/src/signing/fastSignatures.testFixtures.ts),
  which `mock.module`s `ml_dsa87` with the SHAKE256 stand-in in
  [`fastMlDsa87.testFixtures.ts`](../../../packages/crypto/src/signing/fastMlDsa87.testFixtures.ts):
  ML-DSA-87's key and signature lengths, keys derived from the seed, a random
  salt in every signature so two signatures of one message differ, and a
  check that rejects any change to the message, signature, or key. ML-KEM
  stays real. Measured locally one suite at a time, with each package's test
  flags (API on PGlite):

  | Suite | Real wall | Real CPU | Stand-in wall | Stand-in CPU | Tests |
  | --- | --- | --- | --- | --- | --- |
  | Client SDK | 308 s | 622 s | 159 s | 320 s | 4,628 |
  | API | 580 s | 1,149 s | 181 s | 415 s | 3,311 |
  | App | 395 s | 716 s | 315 s | 569 s | 3,847 |

  `mock.module` persists across files in a `--no-isolate` worker and survives
  `mock.restore()`. It does not reach a worker thread or child process, so the
  API's `principalHistorySigner.ts`, `principalHistoryProbeChild.ts`, and
  `principalMutationJournalProcess.ts` import the module themselves. With the
  stand-in on, removing the signature check behind a rejection test in
  `workflows/principals`, `workflows/organizations`, or
  `data/keyingProjectionVerification` still fails that test. A stand-in run
  is for iteration only; see
  [fast local signatures](../verification.md#fast-local-signatures).
- **Split a pane sync test where the engine meets the view.** A test that
  renders panes to show that Explorer finds a peer's change proves two things.
  That the engine finds it, and at what cost, is a scenario in the simulator's
  [`app_scenario_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_scenario_tests.rs),
  which takes milliseconds. That an open view then shows it is one test that
  changes the engine underneath the view with no server:
  [`PaneExplorerLiveChanges.test.tsx`](../../../packages/app/src/shell/pane/tests/PaneExplorerLiveChanges.test.tsx)
  runs in under a second. Together they replaced `PaneLostDocumentHint` and
  `PaneLostMetadataHint` (about 21 s on CI). Before deleting the pane test,
  break the engine and then the view, and check that the old test and its
  replacement both fail. The simulator does not count requests that TypeScript
  sends, so [a budget that the app owns](../../sync/rust-sync-engine-and-simulator.md#where-the-simulator-differs-from-the-api)
  needs its own guard in the app.
- **Wrap timer-backed retries and async UI actions in `act`.** Explorer's
  menu-retry waits run inside `act`, and the recovery-key actions use async
  `act` callbacks; awaiting a synchronous callback restores the act environment
  before asynchronous updates flush and produces warnings. Check warnings in a
  multi-file run, because suite setup can mask a missing scope when a file runs
  alone.

- **Run the client SDK, app, and API files in two workers.** `bun test`
  otherwise runs a package's files one after another in a single process. All
  three suites pass `--parallel=2 --no-isolate` in their package `test` scripts:
  each worker keeps one global across the files it runs, as the serial run did,
  so CPU time stays the same while wall time halves (SDK 528 s to 257 s locally,
  3,996 tests either way; app 890 s to 402 s back to back on a shared host,
  2,838 tests either way; API 996 s to 510 s per database backend, 2,191 tests
  either way, measured while the API also ran on SQLite). Plain `--parallel`
  implies `--isolate` and cost about 2.4 times the CPU for the SDK, 1.5 times
  for the app, and 2 times for the API (880 s wall).
- **Split the long suites across CI runners.** On CI, the API suite runs in
  three Bun shards, the app suite in two, and the bob-and-alice suite in four,
  so no job carries a whole long suite. (The Bun CLI ran in five shards before
  moving to native Rust in `tearleads-cli`, and the client SDK in two until its
  suite shrank; see
  [balancing shards](#balance-shards-by-measured-time).) The old Bun
  CLI suite (33 files, about 15-19 minutes serially on CI) used to run inside
  `Build and test` and was the whole critical path of that job. Its shards ran
  one file at a time: each seed e2e file ran the whole Continuity seed against
  an in-process API, and their timeouts allowed about three times a file's usual
  CI time ([#3174](https://github.com/a2f0/tearleads/pull/3174)). API shards keep
  two workers: with `--parallel=4`, four PGlite workers on one 4-vCPU runner
  pushed a test that takes 3.3 s of its 5 s budget on main past the limit. The
  bob-and-alice scenarios run in four workers: 35 tests took 167 s locally,
  where the serial CI run of 34 took 850 s. Each file used to boot its own
  in-process API; with `--no-isolate` a worker keeps one for all its files. That
  cut the CPU time of the two CI shards from 935 s to 678 s, and their wall time
  from 210 s to 174 s, run back to back on a busy shared host with the same 147
  tests. A new shard layout regroups files inside `--no-isolate` workers,
  so it can expose a test that leaks module state (see the mouse-release fix in
  [`MiniAppControls.test.tsx`](../../../packages/app/src/components/mini-app/controls/MiniAppControls.test.tsx)).
- **Keep worker-safe preload hooks.** In a `--parallel` run Bun calls a
  preload's `afterAll` after every file, not once per run, while
  `--no-isolate` keeps module state for the worker's next file. The app and
  API preloads therefore close the API test adapters only in a serial run
  (`BUN_TEST_WORKER_ID` is unset); closing them per file left later files a
  closed PGlite (`PGlite is closed`), which is why both suites first failed in
  parallel.
- **Scope a process-wide swap to the calls that need it.** Which file runs first
  in a worker decides which one pays for process-wide setup.
  [`runWithBunFetchLock`](../../../packages/sqlite-worker/src/bunFetchLock.ts)
  in `@tearleads/sqlite-worker` used to point `globalThis.fetch` at `Bun.fetch`
  while SQLite loaded and while each database opened, so any request in that
  window skipped MSW and failed with `ECONNREFUSED`. Serially an early file
  always paid for the load; in a worker
  [`Root.suspension.test.tsx`](../../../packages/app/src/mini-apps/root/Root.suspension.test.tsx)
  could be the first, and alone it failed 17 of 30 runs. The lock now sends only
  the loader's `file:` asset to `Bun.fetch` and every other request to the fetch
  it replaced.
- **Run the app's engine tests on the native library.** The app helpers ran the
  Rust engine as size-optimized WASM over `bun:sqlite`, with each SQL statement
  and row crossing as JSON and base64. They now open
  [the native library](../verification.md#app-engine-tests). A database is the
  engine's in-memory one unless a test reopens it. An encrypted file pays a
  key derivation on each open and a rollback journal on each write: with every
  database in a file, `groups`, `miniAppWrites`, and `sharing` below took the
  27 s, 26 s, and 17 s the WASM engine had. Measured locally on a shared
  host, each side twice and alternating: all of `src/shell/pane/tests` in the
  suite's two workers, then four files alone.

  | Run | WASM wall | WASM CPU | Native wall | Native CPU |
  | --- | --- | --- | --- | --- |
  | `src/shell/pane/tests` (66 files) | 205-211 s | 389-399 s | 165-175 s | 283-300 s |
  | `DualPaneProvider.recoveredNoteBackspace` (since moved to the simulator) | 56-76 s | 66-85 s | 45-46 s | 52-53 s |
  | `DualPaneProvider.groups` (since replaced by cheaper tests) | 27 s | 35-36 s | 21-22 s | 27 s |
  | `DualPaneProvider.miniAppWrites` (since replaced by cheaper tests) | 25 s | 26-27 s | 22-23 s | 22 s |
  | `DualPaneProvider.sharing` | 16-17 s | 23-25 s | 12 s | 18 s |

  `PaneRestartRequestVolume` reads SQL beside its live engine and stays on the
  WASM engine.
- **Default `bob-and-alice` native vaults to in-memory SQLite.**
  [`engineDeviceStorage.ts`](../../../packages/bob-and-alice/src/harness/engineDeviceStorage.ts)
  opens each native device on `openNativeMemoryEngine` unless the device, world,
  or file opts into ChaCha20 file-backed vaults via `{ persistent: true }` or
  `keepPersistentDeviceBacking(reason)`. In-memory devices run the same Rust
  engine command bus and report security incidents via
  `listSecurityIncidents()`, while refusing `restart`/`reload` and raw
  `DeviceSql` loudly so scenarios cannot silently drop persistence coverage.
  Across 7 non-restarting baseline scenarios measured sequentially locally on
  macOS, wall time dropped from 190.6 s to 160.3 s (-15.9%; `manyRotations`
  31.2 s to 18.8 s, `rosterVouchedShare` 25.4 s to 19.1 s,
  `writeAccessRecovery` 28.7 s to 23.9 s) and system CPU dropped 41%.

## Balance shards by measured time

Without a table, Bun's `--shard=<i>/<n>` deals the path-sorted files
round-robin, so one shard can draw several of a suite's slowest files. Every
sharded suite's `test` script therefore passes `--timings=test-timings.json`
and splits by that committed table of per-file milliseconds instead: Bun 1.5.0
cuts the path-sorted files into contiguous runs of about equal total time and
costs a file the table lacks, such as a new test, at the table's median. Every
shard computes the same cut from the same files and table, so each file still
runs in exactly one shard.
[`testTimings.test.ts`](../../../scripts/checks/staticAnalysis/testTimings.test.ts)
runs the real `bun test` over a fixture with an unlisted and a stale entry to
prove it, and
[`ciPolicy.test.ts`](../../../scripts/checks/staticAnalysis/ciPolicy.test.ts)
requires every sharded suite to pass `--timings`, its shards to share their
other arguments, and the table to exist (a missing table silently falls back to
round-robin). Under `--parallel` the table also starts the slowest files first,
so a `--no-isolate` worker meets its files in a new order; run each new shard
with CI's arguments before changing a suite's table or shard count.

A table is an input of its package's `test` task only: the root `build`,
`runtime-sources`, and `sources` tasks leave `test-timings.json` out of their
hashes, so a refresh reruns that suite's shards and no dependent's tests
([`turboCache.test.ts`](../../../scripts/checks/staticAnalysis/turboCache.test.ts)).
Refresh the tables from CI runs that executed the suites, such as the nightly
`Uncached tests` run:

```sh
bun run generate:test-timings <ci-run-id>...
```

[`refreshTestTimings.ts`](../../../scripts/testing/refreshTestTimings.ts) reads
the `Build and test` and `Test (...)` job logs, sums the case durations Bun
printed for each file, counts each Turbo task hash once (a replay repeats the
run that produced it), and writes each file's median over the runs for every
package whose script passes `--timings`. It then prints each suite's predicted
shard sums, costing untimed files at the median as Bun does. Case sums leave out
imports and hooks, and under `--parallel` a shard's job takes about half its
sum. Refresh after adding or removing slow files, when the shards' times drift
apart, or before changing a suite's shard count; restore a table you did not
mean to change, since each refresh moves files between shards.

The app, API, and client SDK tables come from three runs on `main`
(51535272509, 51599222836, and 51588683646), the nightly one among them. The
bob-and-alice table
([`test-timings.json`](../../../packages/bob-and-alice/test-timings.json)) was
refreshed from four later CI runs (52148767674, 52137237584, 52137106209, and
nightly 51914956262; 110 files timed, 0 untimed). Costed by those tables, the
round-robin and timed cuts give these shard case sums:

| Suite | Round-robin (s) | Timed (s) |
| --- | --- | --- |
| app | 329, 339 | 334, 334 |
| API | 259, 325, 292 | 288, 295, 294 |
| bob-and-alice | 941, 672, 592, 457 | 634, 648, 674, 706 |

Once the Rust core checks were split into 14 parallel jobs and Web E2E expanded
to six shards, `Test (bob-and-alice 1/3)` held the critical path at 5.2 to
5.3 min (`887 s` of cases on shard `1/3` vs `737 s` and `857 s` on shards
`2/3` and `3/3`). Moving bob-and-alice to four shards with the refreshed table
brings its 2,662 s of cases to 634–706 s per shard.

The 32 `DualPaneProvider` files of the app took 290 s, the slowest 38 s. Under
the earlier three-shard layout, the cut put 12 of them in the middle shard and
20 in the last one. Nine of those files, the slowest among them, are gone since:
cheaper tests of the engine, the SDK, and the app check the same rules.

The client SDK suite runs whole. Its 166 files sum to 23 s of cases. When it had
94 files and 9 s, it was still cut in two, and in two nightly runs each of its
two shards took 37 to 45 s on a runner, 13 to 22 s of it in the test step, beside
`Lint` and Web E2E jobs that start with it and take five to eight minutes. A
second runner only repeated the setup. Its table still starts the slowest files
first; refresh it before sharding a suite that has grown back.

Because the cut is contiguous, the slowest shard cannot drop below the slowest
file and often sits above it.

When the legacy Bun CLI suite ran in CI (before
retirement in favor of native Rust `tearleads-cli`), its table from six CI runs
(931 s in all) predicted shards of 161, 231, 140, 154, and 245 s against the
231 s of `seedAttachmentRace.e2e.test.ts`; four shards would reach 267 s and six
231 s. Splitting that file in two would have lowered the floor to
`seedFolders.e2e.test.ts` (138 s), which only gained at seven shards (161 s).

### Web E2E shards

Web E2E shards
([`packages/app-web/e2e-timings.json`](../../../packages/app-web/e2e-timings.json))
use the same `{ version: 1, files }` millisecond schema through
[`e2eShards.ts`](../../../packages/app-web/scripts/e2eShards.ts) and
[`runE2e.ts`](../../../packages/app-web/scripts/runE2e.ts), refreshed from CI
runs 52129555372 and 52135271000 (the three specs split from
`account-contacts-convergence.spec.ts`). Unlike Bun's contiguous cut,
`partitionE2eShards` pins cross-browser specs (Firefox and WebKit) to the final
shard with a 90 s install-overhead weight and packs the remaining Chromium-only
specs greedily longest-first, costing unrecorded specs at 15 s and ignoring
deleted entries.
To refresh
[`packages/app-web/e2e-timings.json`](../../../packages/app-web/e2e-timings.json),
read the `Spec durations in shard ...` tables from CI `Web E2E` logs that ran
the full suite, sum each top-level spec file's reported seconds across all
browser projects, and record rounded milliseconds in sorted key order.

## Explaining flakes

Widen a suspected race in an untracked probe copy (for example, delay the
follow-up query) and log the state transitions; the failure may be a product
bug the test correctly detected.

- `DualPaneProvider.sameIdentity`, since replaced by cheaper tests, exposed one:
  a recovered pane's Explorer tree reloads from empty, through a root-only list,
  to the identity's containers.
  [`useExplorerSelection`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerSelection.ts)
  therefore remembers the slot of a vanished device-local system container until
  exactly one node has it, stops following on an ambiguous slot, and lets any
  explicit selection cancel it. The reload can still remove the table briefly,
  so a test reads a row from the snapshot that satisfied its wait instead of
  querying again.
- [`SystemMonitorRequests.restore.test.tsx`](../../../packages/app/src/mini-apps/system-monitor/requests/SystemMonitorRequests.restore.test.tsx)
  waits until neither identity has a request in flight and reads the client
  totals and proxied request count from that same snapshot. The runtime settle
  point tracks proxied traffic and quiet time, while the client counts a request
  until its response resolves, so Explorer queries could still be in flight
  right after settling.
- An unexplained failure mode in the same-identity file above,
  `Primary session did not materialize the new organization profile name`,
  failed CI twice, both on `main` on 2026-10-14, and in no failed or retried
  CI attempt among the roughly 370 runs since. Neither log shows
  `ECONNREFUSED`, the signature of the SQLite fetch swap above, and the flake
  stopped two weeks before that fix, so the swap does not explain it. The
  file's own log section holds only the timeout, React's act-environment
  warnings, and a DOM dump truncated before the organization selector. On
  current `main` the file passed 50 of 50 local runs (20 alone, 30 in six
  concurrent loops). The end of
  [`organizationProfileDevices.test.ts`](../../../packages/bob-and-alice/src/scenarios/organizations/organizationProfileDevices.test.ts)
  waits for such a name now. If that fails, capture what the device lists and
  whether it has the profile document.
- [`waitForBusyPaint.test.ts`](../../../packages/app/src/components/mini-app/overlays/waitForBusyPaint.test.ts)
  raced real timers against the 100 ms paint fallback: under eight CPU burners
  its 10 ms sleep overran the fallback in 1 of 50 runs, and a 1,000 ms
  wall-clock bound on the fallback failed at 2,053 ms in a push gate. It now
  stubs `setTimeout`, `clearTimeout`, and `requestAnimationFrame` and fires each
  callback by hand. Test a timer's delay and effect that way rather than
  measuring elapsed time.
- [`workerRuntime.hibernation.pg.test.ts`](../../../packages/api/src/worker/workerRuntime.hibernation.pg.test.ts)
  proves a durable alarm closes an expired session on an evicted hub, so the
  session check must fall due after the second eviction. A fixed 1 s delay
  failed `main`'s Postgres lane on 2026-11-15: the hibernate, publish, and
  hibernate commands outlasted it, and the waking publish closed the socket
  first. Workerd's alarm runs on the real clock, so the test passes an absolute
  `checkAt`, and an attempt whose eviction ends after it retries with a longer
  delay instead of asserting.
- [`folderChangedMeanwhile.test.ts`](../../../packages/bob-and-alice/src/scenarios/folderChangedMeanwhile.test.ts)
  failed `Test (bob-and-alice 1/2)` on `main` (run `51945340869`) and on PRs
  #4470 and #4475 with `Timed out waiting for the folder's new name`.
  `phone.holdFolder(shelf.id)` returns once the parent-lane listing inserts the
  container row, before `phone` has pulled `shelf`'s `container-metadata`
  document (`"Shelf"`). Renaming immediately writes `"Board"` at Loro Lamport 0
  concurrently with `"Shelf"`, so LWW tie-breaking lets `"Shelf"` win whenever
  `laptop`'s peer ID exceeds `phone`'s (widening the race with a temporary 503
  on the metadata pull reproduced `laptop="Shelf"` / `phone="Shelf"` directly).
  Both `folderChangedMeanwhile.test.ts` and
  [`restoredBackupKeepsReading.test.ts`](../../../packages/bob-and-alice/src/scenarios/backup/restoredBackupKeepsReading.test.ts)
  now await `readFolderName` matching the initial name before calling
  `renameContainer` so the rename causally descends from the initial name.

## API test timeout

The API package's `test` script passes `--timeout=15000`, replacing Bun's 5 s
default for every test and hook that sets no timeout of its own (a per-test
argument still wins). Under load, push gates lost lone 5 s timeouts in route
tests that take 1-2.5 s alone (`syncPagination`, `policy`, `organizations`,
`deletedContainerDirectGrant`, and others). The time is real work, not hooks:
registering and signing in one user costs about 0.4 s (0.23 s building the
signed registration body, 0.14-0.21 s for the route), and most route tests
register one to three users and then sign manifests and policies. It scales with
free CPU, so the 5 s default left no room under contention.

The budget comes from JUnit reports of the full suite, measured when it still
also ran on a SQLite backend (two workers each), counting only tests without
their own timeout:

| Run (memory / sqlite) | p99 | p99.9 | Failures |
| --- | --- | --- | --- |
| Normal load (~12), 5 s default | 1.6 / 1.2 s | 2.1 / 2.0 s | 0 / 0 |
| `taskpolicy -c background`, 5 s default | 6.9 / 5.5 s | 11 / 11 s | 143 / 81 |
| `taskpolicy -c background`, 15 s budget | 6.7 / 5.3 s | 15 / 11 s | 7 / 6 |

Throttled, tests ran a median 3.6 times and p90 5.9 times slower than at
normal load, and every failure was a timeout. Of the 13 throttled failures
left, 9 are tests that set their own budget (the 4,098-entry histories at
300 s among them) and 4 reached 15 s on the efficiency cores. The slowest
default-budget test at normal load (2.4 s) times six rounds to 15 s, which is
also the budget most slow API tests already set by hand. Run single files
with the same budget: `API_DATABASE=memory bun test --timeout=15000 <file>`.
Re-measure before changing it, and fix a test that needs more than its share
rather than raising the lane budget.

## Approaches that did not pay off

- **Bulk-inserting history fixtures** without maintaining unused projections
  gave inconsistent results: slightly faster on PGlite, slower on SQLite.
- **One transaction for all 4,098 history setup writes** made the PGlite run
  markedly slower.
- **In-process signing for up to 128 successors** lowered user CPU in the
  purge-history cases, but wall time did not improve consistently on either
  backend. Worker signing stays for multi-version histories.
- **Faster polling** cannot help where the awaited event already completes
  promptly; measure when the event occurs before shortening a wait.
- **A separate package for the client SDK trust kernel** (layers 0 and 1 in
  [`scripts/architecture/clientSdkLayers.ts`](../../../scripts/architecture/clientSdkLayers.ts))
  would skip little. Replaying the 147 SDK-only commits of eight weeks
  (#2953), it still reruns 93% of SDK test time, against 85% for
  per-subsystem test tasks and 69% for perfect per-file selection: kernel
  tests are only 20% of test time, and every other change reruns the rest.
  Publishing is not the obstacle; the SDK's `scripts/buildPackage.ts` bundles
  workspace packages into its tarball.

## Measurement notes

- `bun test --cpu-prof <test-file>` profiles JavaScript from Bun 1.5.0 on. It
  does not show time inside native code; time those phases with
  `performance.now()` marks in an untracked probe copy of the test.
- Compare wall time with user CPU. Wall time well above CPU, or elapsed times
  that alternate between two values with similar CPU, mean a test is waiting
  out a timeout, usually after a race.
- Measure API candidates sequentially, with the same flags and host load. Local
  Bun output omits passing cases; add
  `--reporter=junit --reporter-outfile=<path>` for case durations.
- Keep raw logs and probe variants under
  `git rev-parse --git-path test-optimization`; they are not tracked.
