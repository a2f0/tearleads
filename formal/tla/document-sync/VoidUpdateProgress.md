# Void Update Progress

[`VoidUpdateProgress.tla`](./VoidUpdateProgress.tla) models readers of one
document whose server log can hold an update with a false op span (#3135).
Each update declares, under its writer's signature, the operations it carries.
The server cannot read the payload, so it filters a pull by the reader's
frontier against declared spans. An overclaim names an operation nobody ever
carries, so that filter serves it forever. An underclaim hides an operation
behind a span a reader may already cover, so some readers are never served it.

A reader judges each served update in server order. It accepts an update whose
payload is exactly its declared span, which its decoder can read, and whose
dependencies the operations it already holds satisfy. Otherwise it voids the
update and goes on. A completed pull records a processed cursor, the pull's
upper bound, with the judge and the frontier it was reached with. A later pull
sends the cursor only while the device runs the same judge and its frontier
still covers the recorded one. The server then starts the pull after the
cursor.

A reader's Loro runtime can also fail on an update: a WebAssembly trap or
exhausted memory says nothing about the update, and may leave the module
unusable for the rest of the process. Such an update is unsettled
(`RuntimeFailure`). The pull applies what came before it, records no cursor,
and a later pull judges it again. Only the first runtime failure in a process
lifetime counts as an attempt (`failedInLife`, `Restart`); once `MaxAttempts`
lifetimes have each failed the update, it is a final void on that device
(`finalVoid`) until its decoder changes. An honest update that fails that many
lifetimes on one device is void there and nowhere else, which is the accepted
residual, so agreement and currency are stated for devices with equal final
voids. An update whose import always fails the runtime without ending the
process is a trapper (`Trappers`, `TrapperPending`): once the lifetime has
failed, it holds the device, since later failures count nothing. The app then
asks its user to reload, and the reload (`Recycle`) starts a lifetime whose
first failure counts again, so a trapper is a final void after `MaxAttempts`
reloads.

The process can also die while it reads a pull (#3194): a payload that kills
it, or any other death. Its reads run inside a durable window naming the
pull's unsettled updates, and the next lifetime finds the window (`Die`,
`Start`). The window opens once the reader's history is built and closes with
the page's save, which imports the update, so a visible death inside it counts
whatever caused it: other work the process runs meanwhile, the document's own
size while saving, or a killer another tab in the same browser process read.
That falls in the residual above. A window that held one update, in a lifetime
that met no failure, counts an attempt toward it (`Kill`). Any other window
makes its updates suspects (`suspects`), and the device then pulls one update
at a time until it has passed them, so each is read alone and a later death
counts toward it. A death after the app was hidden counts nothing and isolates
nothing (`HiddenKill`): the user ended that lifetime, not the update. A
payload whose import always kills the process is a killer (`KillerPending`);
dying on it is the device's own processing outcome. Only devices in
`FaultyDevices` die visibly (`Kill`): the others stand for readers whose
runtime never fails nor ends their process while the app is visible, so on
them `FaultFreeDevicesCountNothing` checks that a hidden death counts nothing.
Production counts a visible death on any device.

A window the process outlives clears the attempts of the updates it read
(`CleanRead` in `Process`), so deaths far apart, with a read of the update
between them, never add up to a void.

The model collapses a pull's pages into one served inbox (`Pull`) and one
judging step (`Process`). A decoder upgrade may land between the two, which
stands for an SDK upgrade between pages while a continuation is persisted. The
server still serves from the cursor the first page sent, so such a pull leaves
the cursor as it was (`pullJudge`).

Writers are outside actors and devices only read. Commits, decoder upgrades,
state replacement, runtime failures, restarts, and deaths have no fairness.
Only server delivery (`Pull`) and the device's own steps are fair: processing
(`Process`), starting a new lifetime (`Start`), dying on a killer (`Kill`
while `KillerPending`), failing on a trapper (`RuntimeFailure` while
`TrapperPending`), and the user's reload after a failure (`Recycle`), which
the app asks for and only that device's user starts. So no device waits on
another. A user who never reloads keeps the hold until the app next starts.
Every configuration keeps `Recycle` fair, so each result assumes a user who
eventually reloads a page whose runtime failed; the trapper configuration's
negative control (`RecycleRuntime = FALSE`) shows that its result needs it.
Deaths other than a killer's are bounded (`MaxDeaths`): a device whose user
hides the app at every death on a killer never counts it, which is the
accepted residual.

The abstraction maps to production at these seams:

| Model action or predicate | Production implementation |
| --- | --- |
| `HonestCommit` | a span from [`build_queued_history_update`](../../../packages/core/crates/tearleads-runtime/src/documents/commands_doc_mutations.rs) and [`build_history_row`](../../../packages/core/crates/tearleads-engine/src/editing/session_persist.rs), which never queue an empty span; [`assertOutgoingDeclaredSpan`](../../../packages/api/src/workflows/documents/mutations/outgoingUpdateShape.ts) refuses an empty or inverted one |
| `Overclaim` / `Underclaim` | a modified client signing spans its payload does not carry, which the server stores once `assertOutgoingDeclaredSpan` finds the span non-empty and not inverted |
| `Pull` / `Uncovered` | [`resolveSyncPullPagePlan`](../../../packages/api/src/workflows/documents/mutations/syncPullPagination.ts) starting after [`readProcessedThroughSequence`](../../../packages/api/src/documents/documentProcessedCursor.ts), then filtering by the request's version vector |
| `bound` | [`createSyncPullPageResponse`](../../../packages/api/src/workflows/documents/mutations/syncPullPagination.ts) returning the page plan's upper bound as `throughUpdateId` |
| `CursorSendable` | [`read_sendable_processed_cursor`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs), read by [`build_current_frontier`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_purge.rs) before each document pull |
| `Judge` / `Accepts` | [`judge_pulled_updates_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs) and [`judge_decrypted_update_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs), which check the decoded Loro metadata against the signed span before the scratch import, after [`decrypt_document_loro_update_typed`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs) checks the plaintext hash |
| `RuntimeFailure` / `attempts` | [`isLoroRuntimeFailure`](../../../packages/loro/src/runtimeFailure.ts) and [`DocumentVoidStage.LoroRuntime`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) (`loro_runtime`) recorded through [`record_document_sync_verdicts`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs) and [`record_loro_runtime_attempt`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) with lifetime attempt counts while [`mark_loro_windows_not_counting`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) stops the lifetime's windows counting |
| `failedInLife` / `Restart` / `lifeAttempts` | [`EngineWasmTrappedError`](../../../packages/core/src/engine-wasm/engineWasmState.ts) ending the browser worker lifetime immediately in [`createCoLocatedRustEngineWorkerHost`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorker.ts) (`handleEngineTrap`, and abort-on-panic ending native release processes), [`mark_loro_windows_not_counting`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) stopping concurrent open windows from counting, and [`judge_orphan_window`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs) isolating non-counting rows (`OrphanVerdict.Isolate`) instead of charging a second attempt in that lifetime |
| `TrapperPending` / `Recycle` | [`transition_loro_runtime_health`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs) moving [`LoroRuntimeHealth.Healthy`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs) to `LoroRuntimeHealth.RestartRequired`, and [`transition_loro_window_drain`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs) (`LoroWindowDrain`) draining open read windows before reload and holding briefly before reopening if the user stays on the page |
| `Die` / `Pending` | [`LoroWindowPolicy`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_lifetime.rs) (`LoroWindowPolicy.Disabled` on CLI, `LoroWindowPolicy.IsolateOnly` fallback when markers are unavailable, `LoroWindowPolicy.CountVisibleDeaths` enabled via [`createLoroHostLifetimeTracker`](../../../packages/client-sdk/src/sqlite/engine-worker/loro-lifetime/loroHostLifetime.ts) and [`parse_loro_lifetime_config`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_loro_lifetime.rs)), [`write_loro_window`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) invoked from [`judge_and_apply_pulled_document_page_in_window`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) committing a `document_loro_windows` row for unsettled updates and [`delete_own_loro_window`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) CAS-deleting only that window's own row; `mark_loro_windows_not_counting` stops a lifetime's open windows from counting once a second opens, and [`VerifyDocumentHistoryStepMachine`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_verify.rs) (`open_verify_history_window`) skips final `LoroRuntime` voids and wraps each remaining page in a non-counting `History` window |
| `Kill` / `Start` | [`claim_foreign_loro_windows_for_exec`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_isolation.rs) and [`claim_foreign_loro_windows_with_policy`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_isolation.rs) calling [`list_foreign_loro_windows`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) and `judge_orphan_window` in the next lifetime to classify ended-lifetime rows into [`OrphanVerdict.Count`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs), `OrphanVerdict.Isolate`, or [`OrphanVerdict.Discard`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs); `write_loro_window` keeps [`LoroWindowKind.History`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) windows from clobbering [`LoroWindowKind.Read`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) scope rows, and `judge_orphan_window` discards history orphans without charging attempts or suspects |
| `HiddenKill` | [`createLoroHostLifetimeTracker`](../../../packages/client-sdk/src/sqlite/engine-worker/loro-lifetime/loroHostLifetime.ts) ([`transitionLoroHostLifetime`](../../../packages/client-sdk/src/sqlite/engine-worker/loro-lifetime/loroHostLifetimeMachine.ts)) maintaining a positive visibility marker only while synced and visible (removing it on hide, pagehide, or clean exit, and detaching without removing it on worker trap or native crash), [`reconcile_loro_lifetimes_in_storage`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_loro_lifetime.rs) discarding unconfirmed foreign windows via [`delete_loro_windows_for_lifetime`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) (and [`clear_own_loro_windows_on_clean_close`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_loro_lifetime.rs) on clean native handle close), and `claim_foreign_loro_windows_for_exec` refusing to charge foreign windows under `LoroWindowPolicy.IsolateOnly` so hosts without working markers count nothing |
| `suspects` | `document_loro_isolation` managed by [`transition_loro_isolation`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs), [`get_loro_isolation`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs), and [`set_loro_isolation`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs); [`read_isolating_page_limit`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_isolation.rs) sets `maxPageUpdates` on isolating pulls (raising the pull ceiling to [`MAX_ISOLATING_PULL_PAGES_PER_SYNC`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_isolation.rs)) and [`listMissingDocumentUpdatePage`](../../../packages/api/src/documents/documentUpdateStore.ts) caps its page there |
| `finalVoid` | a `loro_runtime` row with [`MAX_LORO_RUNTIME_ATTEMPTS`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) attempts, read back as a known void by [`list_recorded_import_voids`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs) and [`list_final_void_update_ids`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs) |
| `pullJudge` | the pull premise in [`compute_cursor_transition`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs): [`PullPageKind.First`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) records its judge and sent cursor on [`DocumentSyncProgress`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) (`document_sync_progress`), and a later page under another premise returns `CursorTransition.Abandoned` |
| `CursorPastUnsettled` | [`PullPageKind.Held`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) in `compute_cursor_transition`, which returns `CursorTransition.Abandoned` without advancing the cursor |
| `Process` / `cursorVersion` | `record_document_sync_verdicts` called inside [`commit_pulled_page_to_storage`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs), recording the saved snapshot frontier |
| `Upgrade` / `cursorJudge` | [`DOCUMENT_VERDICT_JUDGE`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) (combining the void rules version and Loro decoder identity, mirroring [`loroDecoderIdentity`](../../../packages/loro/src/importMetadata.ts)) |
| `Replace` | a replaced local state whose frontier no longer satisfies the recorded one ([`satisfies_version_vector`](../../../packages/core/crates/tearleads-engine/src/crdt/version_vectors.rs), mirroring [`satisfiesVersionVector`](../../../packages/loro/src/document.ts)); [`delete_document_local_records`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) and [`delete_document_loro_state`](../../../packages/core/crates/tearleads-client/src/repos/document_loro.rs) (called by [`forget_sent_updates`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_clear.rs)) on a rebind, reset, or delete |
| `RefuseVoid` | [`RecordedDocumentVoid`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) and `list_final_void_update_ids` allowing pulls to skip final voids instead of failing the pass |
| `CleanRead` / `strikes` | `delete_own_loro_window` closing the survived window and `record_document_sync_verdicts` ([`delete_accepted_voids`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs)) deleting void rows of accepted updates on save, while `judge_orphan_window` discards `LoroWindowKind.History` windows without touching attempts or suspects |

The checked configuration sets every switch to its safe value. Its invariants
require that:

- no device holds an operation that no signed span declares
  (`VoidNeverApplied`);
- the server never serves a device an update its cursor already stands for
  (`ServedOnceAfterProcessed`);
- two devices that processed the whole log with the same judge and the same
  final voids hold the same operations (`ProcessedDevicesAgree`);
- no update, an honest one the decoder can read included, is a final void
  before `MaxAttempts` lifetimes have each failed it
  (`RuntimeVoidOnlyAfterAttempts`);
- each lifetime counts at most one runtime failure or death
  (`AttemptsWithinLifetimes`), so a process a trap left unusable cannot spend
  another update's attempts;
- a death counts only toward the update alone in its window
  (`KilledAttemptsAreIsolated`), so it never spends the attempts of an update
  read beside others; a window spans the update's judgement and its save, and
  a death there that other work caused is the residual above;
- a device whose runtime never fails counts no attempt
  (`FaultFreeDevicesCountNothing`), so a user hiding or closing the app is no
  evidence against an update;
- an update is a final void only after `MaxAttempts` counted lifetimes with no
  read of it the process outlived between them
  (`VoidOnlyAfterUninterruptedAttempts`).

Its liveness property `DeviceEventuallyCurrent` requires that, once writes
stop, every device holds exactly what a fresh reader on its own decoder holds,
voiding its final voids too. So a device on the newest decoder eventually
imports every honest update, even one an older decoder voided before the
device upgraded, unless `MaxAttempts` lifetimes each failed it there.

Fifteen negative controls each relax one rule, and the negative-control check
asserts the named violation on every run:

- `RefuseVoid = TRUE` is the behavior before #3135: a void fails the whole
  pass, so one false span stops every later update from reaching the device.
  `DeviceEventuallyCurrent` fails.
- `ImportCarriedOps = TRUE` imports what a mismatched payload carries. An
  underclaim's hidden operation reaches a device: `VoidNeverApplied` fails.
  Without that invariant `ProcessedDevicesAgree` fails next, because a device
  already covering the span is never served the underclaim.
- `PullUsesCursor = FALSE` filters by frontier alone, so an overclaim is
  served on every pull: `ServedOnceAfterProcessed` fails.
- `KeepCursorOnUpgrade = TRUE` keeps the cursor across a decoder upgrade. A
  device that voided an update it could not decode never judges it again:
  `ProcessedDevicesAgree` fails against a device that upgraded first.
- `IgnoreCursorVersion = TRUE` keeps the cursor after the local state is
  replaced by an older copy, so the device never pulls what it lost:
  `ProcessedDevicesAgree` fails.
- `IgnorePullPremise = TRUE` records the cursor of a pull upgraded between its
  pages. The server served it from a cursor the old decoder stood for, so an
  update the old decoder voided is never judged again:
  `ProcessedDevicesAgree` fails.
- `MemoizeRuntimeFailure = TRUE` makes a runtime failure a final void at once,
  as a plain memoized void would, so an honest update one trap hit is lost on
  that device: `RuntimeVoidOnlyAfterAttempts` fails.
- `CountEveryFailure = TRUE` counts every runtime failure, so one poisoned
  process spends several attempts: `AttemptsWithinLifetimes` fails.
- `CursorPastUnsettled = TRUE` records the cursor of a pull held at an
  unsettled update, so the update is never served again and the device never
  holds it: `ProcessedDevicesAgree` fails against a device whose runtime did
  not fail.
- `RecordBeforeImport = FALSE` leaves no window, so a death counts nothing and
  every lifetime dies on a killer again: `DeviceEventuallyCurrent` fails.
- `IsolateKills = FALSE` isolates nothing after a death in a window of several
  updates, so a killer behind another update is served in the same page
  forever: `DeviceEventuallyCurrent` fails.
- `CountPageKills = TRUE` counts a death toward the first update of a window
  that held several: `KilledAttemptsAreIsolated` fails.
- `CountHiddenKills = TRUE` counts a death after the app was hidden as a
  visible one: `FaultFreeDevicesCountNothing` fails.
- `KeepAttemptsOnCleanRead = TRUE` leaves the attempts of the updates a window
  the process outlived read. Failures on an update far apart, with a clean
  read of it between them, add up to a void:
  `VoidOnlyAfterUninterruptedAttempts` fails.
- `RecycleRuntime = FALSE` leaves only the bounded, unfair `Restart`: the app
  never asks for a reload, so after one counted failure a trapper holds the
  device for good: `DeviceEventuallyCurrent` fails.

Outside the model: AEAD failures and content keys, which
[`ContentKeyCommitment`](./ContentKeyCommitment.md) checks, so no verdict or
cursor depends on the key a reader holds; duplicate update ids, which still
fail a page; a pull's pages beyond the collapse above, and a cursor withheld
between them, which abandons the pull as an upgrade does; the per-page rebuild
budget, whose deferred updates are served again as a shorter page would leave
them; the retry delay between a process's attempts and its uncounted later
failures, which only hold a pull as a stutter would; a founding view's window,
which reads raw history the device may already have accepted and counts a death
toward the update as a pull's window does (a final void the device already
accepted then fails its founding view, while the device keeps holding it,
outside the model's cursor and sync); a history verification's windows, which
read raw history for a viewer and are charged with nothing (next paragraph); a
page cut short by a runtime failure, whose earlier updates' attempts production
also clears and the model keeps, which only makes voids likelier; a death in
the live apply after a page's save, when the update is already accepted; a
document isolating suspects that waits longer than the window gate allows (30
seconds) for other documents' windows to close, which then reads beside them
and counts nothing, so it only delays progress as a stutter would; the record
of import voids that spares a device a second import of an update under the
same judge; and devices' own writes. Every update's dependencies are on
operations committed before it: the server refuses a declared dependency past
its peer's committed frontier, and readers void an update whose payload depends
on other operations than it declares (#3194, B2). So a dishonest writer can no
longer forge a dependency on a later update that a device judging an update
again (after an upgrade or a replaced state) would accept while a device
judging in server order voided it. [PeerOwnership](./PeerOwnership.md) models
that rule.

History verification (`verify_remote_history_against_local`, #2970) has no
action in the model, and prose is enough for it. Each of its pages reads raw
history in a `history` window. The process outliving that window clears no
attempt, and the process dying in it leaves a row the next claim deletes
without recording an attempt or a suspect. So neither step changes `attempts`,
`strikes`, `finalVoid`, or `suspects`: a `DieVerifying` action would change
only the phase, as the restart of a process that counted nothing does, which
the model already leaves out (`Restart`). An action that cannot change those
variables cannot break an invariant stated over them, so checking it would
check its own `UNCHANGED` clause. The risk is in the implementation, a history
orphan judged as another kind's, and unit tests in `tearleads-client` cover
`judge_orphan_window` and `write_loro_window`.

A history window touches the model's other windows in one way: while it is
open, no window of its lifetime counts a death, by the union rule in the
`Die` row. Production then counts fewer deaths than the model, never more,
so every safety invariant still holds. A verification of a document whose own
scope is isolating (after claiming foreign orphans) reads nothing and ends
`unsettled`. It skips final `loro_runtime` voids already recorded under the
running judge without re-decrypting or re-importing them, while re-judging
deterministic import voids in scratch without recording verdicts, so no
device's voids, cursor, or held operations depend on it.

The configuration bounds two devices, two updates, two decoder versions, one
state replacement, and two attempts over two process lifetimes on one device
whose runtime can fail (`FaultyDevices`); the other device stands for readers
whose runtime never fails. TLC explores 2,579,790 generated and 741,916
distinct states at depth 30 in about 2.5 minutes with one worker, reloads after
a failure included (360,786 distinct without them); clearing the attempts of a
read update merges states the count kept apart before. Before runtime failures
the same bounds explored 51,547 distinct states, and three updates also passed
(1,398,292 distinct states in about 5 minutes with one worker). The clean-read
control runs against it, since only a replaced state serves an accepted update
to a pull again. [`VoidUpdateProgressKills.cfg`](./VoidUpdateProgressKills.cfg)
checks deaths with one decoder and no replacement: a killer at the second
update and two other deaths, hidden or not. TLC explores 233,306 generated and
81,689 distinct states at depth 24 in about 12 seconds; the four death controls
run against it. [`VoidUpdateProgressTraps.cfg`](./VoidUpdateProgressTraps.cfg)
checks a trapper at the first update with one decoder, no replacement, and no
restart but reloads: 7,689 generated and 2,940 distinct states at depth 19, in
about a second; the reload control runs against it. The main configuration has
no killer, trapper, or other death, so its state space is the one above. This
is exhaustive bounded model checking, not an unbounded proof.
