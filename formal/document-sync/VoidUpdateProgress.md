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

A key rotation rebuilds history the device already accepted (`Rotate`), one
update a window while the scope isolates. A death there is far likelier the
rebuild's size or state than the update, so it counts toward the device's
rotation of the document, never toward an update, and isolates the update
(`DieRotating`, `rotationDeaths`). After `MaxAttempts` such deaths under one
decoder the device starts no rotation of the document and leaves it to other
members; nothing else it does waits on that, and no other device waits on it.
A rebuild that completes below the limit (`RotateDone`), or a new decoder
(`Upgrade`), starts over. Raw history also holds updates the device has not
accepted; production reads a rotation page holding one as a sync pass reads
it, so the model's pull reads stand for it. A window the process outlives
clears the attempts of the updates it read (`CleanRead` in `Process` and
`RotateDone`), so deaths far apart, with a read of the update between them,
never add up to a void.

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
| `HonestCommit` | a span from [`createPendingUpdateFields`](../../packages/client-sdk/src/data/documents/documentSync.ts), which never queues an empty span; [`assertOutgoingDeclaredSpan`](../../packages/api/src/workflows/documents/mutations/outgoingUpdateShape.ts) refuses an empty or inverted one |
| `Overclaim` / `Underclaim` | a modified client signing spans its payload does not carry, which the server stores once `assertOutgoingDeclaredSpan` finds the span non-empty and not inverted |
| `Pull` / `Uncovered` | [`resolveSyncPullPagePlan`](../../packages/api/src/workflows/documents/mutations/syncPullPagination.ts) starting after [`readProcessedThroughSequence`](../../packages/api/src/documents/documentProcessedCursor.ts), then filtering by the request's version vector |
| `bound` | [`createSyncPullPageResponse`](../../packages/api/src/workflows/documents/mutations/syncPullPagination.ts) returning the page plan's upper bound as `throughUpdateId` |
| `CursorSendable` | [`readSendableProcessedCursor`](../../packages/client-sdk/src/data/persistence/documents/records/sendableProcessedCursor.ts), read by [`readProcessedCursorForSync`](../../packages/client-sdk/src/workflows/documents/sync/processedCursor.ts) before each store pull and by [`readContainerMetadataProcessedCursor`](../../packages/client-sdk/src/workflows/container-contents/metadata/metadataSyncVerdicts.ts) before each container metadata pull |
| `Judge` / `Accepts` | [`validateDocumentSyncUpdateImports`](../../packages/client-sdk/src/data/documents/shared/sync/documentSyncImportVerdicts.ts) and [`judgeUpdate`](../../packages/client-sdk/src/data/documents/shared/sync/documentSyncScratchHistory.ts), which checks the decoded Loro metadata against the signed span before the scratch import, after [`judgeDocumentSyncUpdateDecryption`](../../packages/client-sdk/src/data/documents/shared/crypto.ts) checks the plaintext hash |
| `RuntimeFailure` / `attempts` | `judgeUpdate` returning `runtime_failure` for [`isLoroRuntimeFailure`](../../packages/loro/src/runtimeFailure.ts), `LoroRuntimeFailureLedger.noteFailure`, and [`recordDocumentSyncRuntimeFailures`](../../packages/client-sdk/src/workflows/documents/sync/processedCursor.ts), which records the `loro_runtime` row and its `attempts` before the page is saved, and in the same transaction stops the lifetime's windows counting ([`markLoroWindowsNotCountingInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/loroWindowPersistence.ts)) |
| `failedInLife` / `Restart` / `lifeAttempts` | [`processLoroRuntimeFailures`](../../packages/client-sdk/src/data/documents/shared/sync/loroRuntimeFailureLedger.ts), the ledger a process starts with, which counts only its first failure (`LoroRuntimeFailureLedger.hasFailed`); its first failure anywhere also calls `noteFailed`, whose marker makes [`judgeOrphanWindow`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts) isolate a window that lifetime held open (`endedFailed`); a window row [`settleDocumentSyncLoroWindow`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts) cannot delete keeps that marker standing (`noteUnsettledWindow`), and a claim in one database does not drop it (`forget`), since that lifetime's windows may stand in another |
| `TrapperPending` / `Recycle` | the realm's runtime health ([`transitionLoroRuntimeHealth`](../../packages/client-sdk/src/data/documents/shared/sync/loroRuntimeHealthMachine.ts)), which the process ledger's first failure moves to `restartRequired` ([`createRealmLoroRuntimeFailures`](../../packages/client-sdk/src/data/documents/shared/sync/loroRuntimeFailureLedger.ts)); the app's [`RuntimeRestartNotice`](../../packages/app/src/shell/layout/RuntimeRestartNotice.tsx) offers Reload, and only the user's press calls [`prepareRuntimeRestart`](../../packages/client-sdk/src/workflows/documents/sync/runtimeRestart.ts), which drains the lifetime's read windows (`drainWindows`, through [`transitionLoroWindowDrain`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowDrainMachine.ts): no window admitted until the open ones close, or 10 seconds pass, and then for a hold of 5 seconds) before the page reloads, so a page that reloads at once leaves no window open; a page its user kept admits them again after the hold and asks for its restart again. A window still open at the reload ends with the page hidden, so it counts nothing, as the model's dropped inbox does |
| `Die` / `Pending` | [`openDocumentSyncLoroWindow`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts), which commits the page's unsettled updates as a `document_loro_windows` row once `validateDocumentSyncUpdateImports` has built the reader's history and before it reads the first update (`beforeUpdateReads`); [`closeDocumentSyncLoroWindowInTransaction`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts) deletes it in the page's save, and `settleDocumentSyncLoroWindow` deletes it when no save commits. Each sync pass holds its own window ([`DocumentSyncLoroWindow`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts)) and deletes only the row that window wrote ([`deleteOwnLoroWindowInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/loroWindowPersistence.ts)), so two passes on one scope never settle each other's. The model's one window is the union of a lifetime's open windows across documents, passes, and databases: a row counts only while it is the lifetime's only open window (`openWindowCount`), and opening a second stops every row of the lifetime counting, in its transaction (`markLoroWindowsNotCountingInTransaction`) and in each other database the lifetime has a window open in ([`stopCountingElsewhere`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts)). Container metadata pulls, each page of a rotation's raw history and its settlement, a founding view, and each page of a history verification read served updates in windows of their own ([`judgeUnrecordedDocumentSyncImports`](../../packages/client-sdk/src/workflows/documents/sync/unrecordedImports.ts) for rotation's raw history, the founding view, and [`verifyDocumentHistory`](../../packages/client-sdk/src/workflows/documents/history/documentHistoryVerification.ts)), so every read of served updates is inside a window; a caller of `validateDocumentSyncUpdateImports` that passes no `beforeUpdateReads` marks the lifetime failed (`noteFailed`), so its death counts toward no update. A claim judges each orphan by the markers it read before deleting any row |
| `Kill` / `Start` | [`claimDocumentSyncOrphanWindows`](../../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts) in the next lifetime: [`createLoroLifetimes`](../../packages/client-sdk/src/data/documents/shared/sync/loroLifetime.ts) tells an ended lifetime by its released Web Lock, [`claimOrphansInTransaction`](../../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts) settles only an orphan its own delete removed ([`deleteLoroWindowInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/loroWindowPersistence.ts)), so two tabs count one death once even on a host whose database worker does not keep their transactions apart, and `judgeOrphanWindow` counts a window [`loroWindowCounts`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts) opened as counting. A history verification's window never counts (`loroWindowCounts`) and its orphan is discarded (`judgeOrphanWindow`): no attempt, no suspect, and no rotation death, which the model leaves out (below); its row never takes the place of another window's on the scope ([`loroWindowTakesScopeRow`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts)), so a death beside a sync pass's window still isolates that window's updates. A window isolating suspects reads alone through the lifetime's window gate ([`transitionLoroWindowGate`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowGate.ts)), as the model's fairness on deaths assumes an isolated read does: no other window of the lifetime is open, and no read of a served update runs outside one. Loro work on accepted data may run beside it (another lane building its reader's history, the editor), which the residual on other work covers |
| `HiddenKill` | the hidden marker `createLoroLifetimes` keeps in `localStorage` while the app is hidden with a window open; `judgeOrphanWindow` discards a window whose lifetime `endedHidden`. A lifetime that cannot keep markers (`keepsMarkers`) opens only windows that count nothing |
| `suspects` | `document_loro_isolation`, through [`transitionLoroIsolation`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts); [`readDocumentSyncPageLimit`](../../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts) makes the next pull send `maxPageUpdates`, and [`listMissingDocumentUpdatePage`](../../packages/api/src/documents/documentUpdateStore.ts) caps its page there |
| `finalVoid` | a `loro_runtime` row with [`MAX_LORO_RUNTIME_ATTEMPTS`](../../packages/client-sdk/src/data/documents/shared/sync/loroRuntimeFailureLedger.ts) attempts, read back as a known void by [`recordedImportJudgements`](../../packages/client-sdk/src/workflows/documents/sync/processedCursor.ts) |
| `pullJudge` | the pull premise in [`processedCursorTransition`](../../packages/client-sdk/src/data/persistence/documents/records/processedCursorState.ts): a pull's first page records its judge and sent cursor (`pullJudge`, `pullSentCursor` on `document_sync_progress`), and a later page under another premise is `abandoned` |
| `CursorPastUnsettled` | the `held` page position in `processedCursorTransition`, which abandons the pull, set from `hasHeldPull` |
| `Process` / `cursorVersion` | [`recordDocumentSyncVerdictsInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/documentSyncVerdictPersistence.ts) as the commit side effect of a document's record save, or of [`commitStoredMetadataMutation`](../../packages/client-sdk/src/data/persistence/container-contents/containerMetadataMutationPersistence.ts) through [`containerMetadataVerdictRecorder`](../../packages/client-sdk/src/workflows/container-contents/metadata/metadataSyncVerdicts.ts), recording the saved `snapshotEndVersion` |
| `Upgrade` / `cursorJudge` | [`documentVerdictJudge`](../../packages/client-sdk/src/data/documents/shared/sync/documentUpdateVerdict.ts), from [`loroDecoderIdentity`](../../packages/loro/src/importMetadata.ts) and the void rules version |
| `Replace` | a replaced local state whose frontier no longer satisfies the recorded one ([`satisfiesVersionVector`](../../packages/loro/src/document.ts)); [`deleteDocumentSyncVerdictsInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/documentSyncVerdictPersistence.ts) on a rebind or delete |
| `RefuseVoid` | [`assertNoVoidedDocumentSyncUpdates`](../../packages/client-sdk/src/data/documents/shared/sync/documentUpdateVerdict.ts), which rotation still uses for the history it re-encrypts |
| `Rotate` / `rebuilding` | [`pullVerifiedRawHistoryForRotation`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRawHistoryPull.ts), whose pages [`rotationIncomingUpdateIsolation`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRawHistoryJudge.ts) judges with `judgeUnrecordedDocumentSyncImports` against the live document's version ([`DocumentSyncLoroReads`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts)); [`pageWindowKind`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts) opens a rotation window ([`LoroWindowKind`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts)) only when that version covers every update the page reads, and a `read` window otherwise; `loroWindowCounts` lets a rotation window count whatever its page held, since its death is charged to the rotation. [`claimThenAssertDocumentRotationAvailable`](../../packages/client-sdk/src/workflows/documents/sync/rotationAvailability.ts) claims the scope's orphans first and refuses with [`DocumentRotationUnavailableError`](../../packages/client-sdk/src/workflows/documents/sync/rotationAvailability.ts) once the rotation is unavailable under the running judge |
| `DieRotating` / `rotationDeaths` | `judgeOrphanWindow` returning a rotation-death [`OrphanVerdict`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts) for a counting rotation window, which [`applyOrphanVerdict`](../../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts) records through [`transitionRotationAvailability`](../../packages/client-sdk/src/data/documents/shared/sync/rotationAvailabilityMachine.ts) in `document_rotation_availability` ([`writeRotationAvailabilityInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/rotationAvailabilityPersistence.ts)), at most once a claim, and isolates the window's updates; [`reportRotationDeath`](../../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts) reports each death to the host's diagnostics and Sentry, and the one that makes the rotation unavailable. At the limit production first passes through `leavingOut` when that death's window read one update alone (out of the model, below). The model's limit, MaxAttempts, stands for [`MAX_ROTATION_DEATHS`](../../packages/client-sdk/src/data/documents/shared/sync/rotationAvailabilityMachine.ts), equal to `MAX_LORO_RUNTIME_ATTEMPTS` |
| `RotateDone` | [`noteDocumentRotationRebuilt`](../../packages/client-sdk/src/workflows/documents/sync/rotationAvailability.ts) once a rotation's raw pull completed, which clears a dying state, and a `leftOut` one's deaths, but neither an unavailable nor a `leavingOut` one; [`currentRotationAvailability`](../../packages/client-sdk/src/data/documents/shared/sync/rotationAvailabilityMachine.ts) reads a state under another judge or server document as available |
| `CleanRead` / `strikes` | [`noteDocumentSyncLoroWindowVerdicts`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts), which notes the updates a page's window read except one the runtime failed on or left unread, and [`clearSurvivedLoroAttemptsInTransaction`](../../packages/client-sdk/src/data/persistence/documents/records/documentSyncVerdictPersistence.ts), which deletes their non-final `loro_runtime` rows when the window closes, in the page's save (`closeDocumentSyncLoroWindowInTransaction`) or when no save commits (`settleDocumentSyncLoroWindow`), for sync, metadata, rotation, and founding-view windows alike. A history verification's window notes none and clears none ([`loroWindowClearsAttempts`](../../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts)), since verification writes nothing but its window rows. A window whose Loro work after the judge threw, or, on a sync or metadata page, whose save threw before it committed, clears none ([`runDocumentSyncLoroWork`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts), [`noteDocumentSyncLoroWorkFailed`](../../packages/client-sdk/src/workflows/documents/sync/loroPassWindow.ts)): it was no clean read. A save also deletes the void rows of the updates it accepted (`recordDocumentSyncVerdictsInTransaction`) |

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
  (`VoidOnlyAfterUninterruptedAttempts`);
- a death rebuilding accepted history for a rotation never spends an update's
  attempts (`RotationDeathsSpareUpdates`).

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
- `CountRotationKills = TRUE` counts a death in a rotation's window toward the
  update it read, the behavior before this rule:
  `RotationDeathsSpareUpdates` fails, and an honest update the device accepted
  is voided one crash in a rotation at a time.
- `KeepAttemptsOnCleanRead = TRUE` leaves the attempts of the updates a window
  the process outlived read. Failures on an update far apart, with a clean
  read of it between them, add up to a void:
  `VoidOnlyAfterUninterruptedAttempts` fails.
- `RecycleRuntime = FALSE` leaves only the bounded, unfair `Restart`: the app
  never asks for a reload, so after one counted failure a trapper holds the
  device for good: `DeviceEventuallyCurrent` fails.

A [rotation baseline](../../docs/glossary/keys.md#rotation-baseline) is an
ordered group of ordinary updates, its segments, so the model needs no state
for one: `Judge` reads a segment as it reads any update, with the same
verdicts, and a segment whose parents no earlier served update carries is
void like any other. Its abstraction is unchanged from when a baseline was a
snapshot the judge imported apart. The void rules version changed with that
rule, which is an `Upgrade` here: a device judges again whatever it voided
under the older judge.

Outside the model: the rotation-baseline redirect of a pull's first page, which
skips only updates after the cursor that the baseline covers
([`BaselineDominance`](./BaselineDominance.md) checks that gate); the group
rules a served baseline must meet (index order from its first segment on a
page requested with no version, one baseline, the signed count and digest),
which
[`judgeServedBaselineGroups`](../../packages/client-sdk/src/data/documents/shared/sync/baselineGroupProgress.ts)
checks before `Judge` reads a payload, and a segment served without the segments
it builds on, which
[`settleBaselineGroupVerdicts`](../../packages/client-sdk/src/data/documents/shared/sync/baselineGroupProgress.ts)
tells from a void once `Judge` has read the page: it is void only when every
operation it lacks is one an unapplied segment of its group, served earlier in
the pull, declared; both fail the pass without a verdict, as a duplicate update
id does; AEAD failures and content keys, which
[`ContentKeyCommitment`](./ContentKeyCommitment.md) checks, so no verdict or
cursor depends on the key a reader holds; duplicate update ids, which still fail
a page; a pull's pages beyond the collapse above, and a cursor withheld between
them, which abandons the pull as an upgrade does; the per-page rebuild budget,
whose deferred updates are served again as a shorter page would leave them; the
retry delay between a process's attempts and its uncounted later failures, which
only hold a pull as a stutter would; a rotation page that reads several updates,
whose death counts toward the rotation as one alone does, so the model reads
one; a founding view's window, which reads raw history the device may already
have accepted and counts a death toward the update as a pull's window does (a
final void the device already accepted then fails its rotation proof and
founding view, while the device keeps holding it, outside the model's cursor and
sync); a history verification's windows, which read raw history for a viewer and
are charged with nothing (next paragraph); a page cut short by a runtime
failure, whose earlier updates' attempts production also clears and the model
keeps, which only makes voids likelier; deaths outside a rotation page's window,
between pages or in its final comparison, which count toward nothing; a death in
the live apply after a page's save, when the update is already accepted;
acceptance itself, which the model's `Rotate` checks against what the device
holds and production reads off the update's declared span against the live
document's version, so a writer that declares a span of counters already
committed passes an update the device never held as accepted (an honest server
accepts such a span, per
[advisory op spans](../../docs/sync/advisory-op-spans.md)): rotation deaths on
it count toward the rotation, which then reads one update a page while deaths
stand
([`rotationIsolates`](../../packages/client-sdk/src/data/documents/shared/sync/rotationAvailabilityMachine.ts)),
and when the limit's death read one update alone production does not stop at
once but rebuilds once more leaving that update out (`leavingOut` in
`rotationAvailabilityMachine.ts`), adding each update that rebuild then dies
reading alone, and
[`assertExactDocumentHistory`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationProvenance.ts)
decides: a rebuild without them that still equals the live document rotates and
leaves them out from then on (`leftOut`, through
[`noteDocumentRotationProven`](../../packages/client-sdk/src/workflows/documents/sync/rotationAvailability.ts),
up to
[`MAX_ROTATION_LEFT_OUT`](../../packages/client-sdk/src/data/documents/shared/sync/rotationAvailabilityMachine.ts)
updates), and one whose live document holds counters within a left-out span that
the rebuild lacks (`heldLeftOut`) shows the device holds one and stops this
device's rotations
([`noteDocumentRotationDiverged`](../../packages/client-sdk/src/workflows/documents/sync/rotationAvailability.ts)),
where the model stops at once
([rotation deaths](../../docs/sync/rotation-deaths.md)); a document isolating
suspects that waits longer than the window gate allows (30 seconds) for other
documents' windows to close, which then reads beside them and counts nothing, so
it only delays progress as a stutter would; the record of import voids that
spares a device a second import of an update under the same judge; and devices'
own writes. Every update's dependencies are on operations committed before it:
the server refuses a declared dependency past its peer's committed frontier, and
readers void an update whose payload depends on other operations than it
declares (#3194, B2). So a dishonest writer can no longer forge a dependency on
a later update that a device judging an update again (after an upgrade or a
replaced state) would accept while a device judging in server order voided it.
[PeerOwnership](./PeerOwnership.md) models that rule.

History verification (`verifyDocumentHistory`, #2970) has no action in the
model, and prose is enough for it. Each of its pages reads raw history in a
`history` window. The process outliving that window clears no attempt, and
the process dying in it leaves a row the next claim deletes without recording
an attempt, a suspect, or a rotation death. So neither step changes
`attempts`, `strikes`, `finalVoid`, `suspects`, or `rotationDeaths`: a
`DieVerifying` action would change only the phase, as the restart of a
process that counted nothing does, which the model already leaves out
(`Restart`). An action that cannot change those variables cannot break an
invariant stated over them, so checking it would check its own `UNCHANGED`
clause. The risk is in the implementation, a history orphan judged as another
kind's, and tests cover it: the table tests of `judgeOrphanWindow`,
`loroWindowCounts`, and `loroWindowClearsAttempts`, and the window tests in
`loroWindowsHistory.test.ts`.

A history window touches the model's other windows in one way: while it is
open, no window of its lifetime counts a death, by the union rule in the
`Die` row. Production then counts fewer deaths than the model, never more,
so every safety invariant still holds. For progress, a document isolating
suspects reads alone through the window gate, and a verifier holds a window
only for one page's Loro work, so it delays that read by at most a page or
the gate's wait, as any other document's window does. A verification of a
document whose own scope is isolating reads nothing. It also judges recorded
import voids again, which changes only its own rebuild: it records no
verdict, so no device's voids, cursor, or held operations depend on it.

The configuration bounds two devices, two updates, two decoder versions, one
state replacement, and two attempts over two process lifetimes on one device
whose runtime can fail (`FaultyDevices`); the other device stands for readers
whose runtime never fails, and no rotation. TLC explores 2,579,790 generated
and 741,916 distinct states at depth 30 in about 3 minutes with one worker,
reloads after a failure included (360,786 distinct without them); clearing the
attempts of a read update merges states the count kept apart before. Before
runtime failures the same bounds explored 51,547 distinct states, and three
updates also passed (1,398,292 distinct states in about 5 minutes with one
worker). The clean-read control runs
against it, since only a replaced state serves an accepted update to a pull
again. [`VoidUpdateProgressKills.cfg`](./VoidUpdateProgressKills.cfg) checks
deaths with one decoder and no replacement: a killer at the second update, two
other deaths, hidden or not, and two rotations, enough for two rotation deaths
to make the rotation unavailable. TLC explores 579,394 generated and 202,145
distinct states at depth 29 in about 30 seconds; the four death controls and
the rotation control run against it.
[`VoidUpdateProgressTraps.cfg`](./VoidUpdateProgressTraps.cfg) checks a
trapper at the first update with one decoder, no replacement, and no restart
but reloads: 7,689 generated and 2,940 distinct states at depth 19, in about
a second; the reload control runs against it. The main configuration has no
killer, trapper, or other death, so its state space is the one above. This is
exhaustive bounded model checking, not an unbounded proof.
