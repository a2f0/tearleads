# Raw Document-History Recovery

Raw history is a deliberate recovery mode for clients that must reconstruct a
document without trusting a writer-supplied
[rotation-baseline coverage claim](./document-rekey-and-audit-history.md#declared-coverage-is-trusted-not-verified).
The server still authenticates the request and freezes pagination at one
[commit LSN](../glossary/sync.md#commit-lsn), but it bypasses baseline
redirection and returns every retained missing update plus the
[content-key bundle](../glossary/keys.md#content-key-bundle) for every served epoch.

## Client Contract

Call `RemoteDocumentService.syncRemoteDocument` with `historyMode: "raw"`, a
null local [version vector](../glossary/content.md#version-vector), and no
outgoing updates.
Ordinary sync omits `historyMode`.

A raw consumer must:

1. start with an empty scratch document;
2. authenticate, decrypt, and poison-isolate every response update, and leave
   out each [void update](../glossary/content.md#void-update) the import judge
   names, as a sync pass does;
3. retain the cursor and each page's verified projection state only in memory,
   then drain every bounded page;
4. reconstruct exactly what a sync pass applied: every original ordinary
   update and every served
   [rotation baseline](../glossary/keys.md#rotation-baseline) segment the
   judge accepted, and no history checkpoint installed on this device;
5. use a preliminary raw pull to prove each pending delta
   operation-for-operation against the live history, settle only those proven
   rows, and then perform a definitive raw pull;
6. publish the rebuilt document once through a guarded atomic install.

Raw recovery never trusts a baseline's coverage: every ordinary update is
imported whether or not a baseline's segments cover it, so a baseline can
only add operations. The judge reads a served segment as it reads any update,
and the segment is reconstructed exactly when sync applies it to the live
document: the judge accepted it, so it is signed by a writer of the document,
authenticated, and consistent with every operation served before it. Its
operations are in the live document, and a rebuild without them could never
equal the live history, so every rotation and unlink of the document would
fail. That makes the reconstruction no wider than sync: each page's judged
updates go through the same import a sync pass applies to the live document.
A segment the judge voided, or whose verdict is unsettled, is one sync has
not applied, and the history checkpoint installed on this device was never
served, so none of them enters the rebuild. A raw page whose served baseline
breaks its
[group rules](./document-rotation-baselines.md#reader-checks) fails like
any invalid page, before the judge reads it.

The built-in document content-key [rotation](../glossary/keys.md#rotate) preflight
implements this contract. It judges each page's stream as a sync pass does and
leaves out its voids; a sync pass never applied a void either, so the rebuilt
history must still equal the live one. A void this device already recorded
stays void without a Loro call, and the judge has no rebuild budget, so it
defers nothing. Once the rebuild proves equal to the live history, the
rotation records each void its payload alone decides (a metadata or
plaintext-integrity void) and reports it the first time this device meets it.
An import void depends on the history it is judged against, which a sync pass
may have started from a baseline, so the rotation leaves it out without
recording it. An update held after a Loro runtime failure fails the rotation,
which retries later
([advisory op spans](./advisory-op-spans.md#rotations-and-unlinks)). Each
page reads in a read window. When the live document covers every update the
page reads, the window's death counts toward this device's rotation of the
document rather than any update; after three under one judge the device starts
no rotation of it and leaves rotation to other members, unless the third read
one update alone: the next rebuild leaves it out, and rotates when the result
still equals the live document. A page reading an
update the device has not accepted counts a death toward it, as a sync pass
does ([Loro runtime failures](./advisory-op-spans.md#loro-runtime-failures)).
An interrupted page, a poison update, a changing
document generation, or a superseding pane leaves the previous durable document
intact. Durable pending rows are settled remotely before the rotation proof
can be returned. Every pending row is an ordinary update: a baseline is built
for the request that rotates and never queued.

The history checkpoint this device installed proves nothing about where its
operations came from: the client cannot tell a local edit from one a forged
baseline introduced. A preliminary raw reconstruction therefore imports,
besides the served history, only queued local
deltas and must contain the exact live operation history before settlement (it
may also contain concurrent remote work). The deterministic operation-log
identity type-tags binary, string, and structural values so distinct operation
payloads cannot collapse to the same serialized identity. Each change's
recorded commit time is part of that identity, so the same operations under
different times are a different history. Two holders of the same operations
can split them into different runs and changes by the path that imported them,
as a reader that held part of a change does when a baseline segment brings
the rest, so the identity regroups each history's operations into one
[canonical form](../../packages/loro/README.md#history-identity) before comparing.
It detects a forged
baseline that reuses genuine version-vector identities, and per-row range
comparison proves that each queued binary delta contains the live document's
exact operations. The comparison imports a partial peer range into a scratch
document that holds what the range depends on and none of the range, so an
honest local delta authored on a remotely
restored baseline remains verifiable without widening the delta's declared
range. This proof completes before a dependent local edit can be re-encrypted
or published.

Settlement is restricted to that exact proven row set; a sibling pane appending
or replacing an ordinary row aborts rotation before the new row can be sent.
Settlement persistence shares the document identity-write chain with sync
finalization, so a concurrent remote import must append its history before
settlement can persist the shared document. After settling proven local rows,
the client performs a definitive raw pull so remote work racing the submit is
included.

A successful guarded install atomically replaces the local history checkpoint
and prunes the local-history tail the rebuild covers. Every tail row must
match the verified rebuild's exact operations for its declared range, and a
row still queued aborts the install: it is local work no served history
stands for. This
canonical comparison treats the two directions of a single-element deletion as
equivalent: coalescing backspaces can change that span's length from `1` to `-1`
without changing its target or position. Targets, positions, counters, and
multi-element deletion order remain exact. The comparison does not depend on
where a blob's operations were cut, so a later recovery proves and prunes the
segments a synced rotation baseline left in the tail; version-vector
coverage alone is insufficient and a same-frontier fork aborts the install.

Final history and generation verification remain on the document
identity-write chain through that install, so a scheduled sync cannot advance
live state in the check-to-persist interval. Coverage is selected only after
the guarded install transaction acquires its write lock, preventing a
concurrent append from surviving as a stale or forged redirect after recovery.
The same transaction advances the canonical `recoveryGeneration`. Enqueues and
record saves capture that generation before waiting for the mutation queue; a
writer released after recovery must reject its stale fence and reload instead
of appending history or publishing its pre-recovery document.

[Custom `DocumentsPersistence` adapters](../developer/client-sdk/custom-document-persistence.md)
opt in by declaring `supportsAtomicRecoveryHistoryPruning: true` and
implementing that guarantee in `commitDocumentMutation`: rejecting pending
rows, selecting the exact-history-matching tail rows, rejecting an unrelated
or same-frontier forged
tail, and rejecting any tail row that lacks a durable row identifier and
therefore cannot be pruned. Replacing the checkpoint, pruning the selected rows,
and committing the canonical document must be one guarded transaction. Rotation
recovery refuses adapters that declare the capability `false`. If the exact
checkpoint-history gate or canonical-record comparison rejects the recovery
candidate, or if volatile runtime/trust ownership changes before the transaction
commits, the adapter rolls back the complete install, including checkpoint/tail
pruning, projection writes, and pending-row settlement. The checkpoint gate must
reject a candidate that does not dominate the stored version vector or does not
retain the stored checkpoint's exact operation-log prefix; the in-memory
conformance adapters exercise the same stale and same-frontier-fork rejection as
SQLite. The generation guard and SQLite `COMMIT` dispatch share one synchronous
slice, so ownership cannot change between the final decision and commit
dispatch.

If a retained update references a present, verified content-key bundle whose
key is no longer reachable — including a predecessor epoch whose retained
[keyring](../glossary/keys.md#container-kek-keyring) is absent — the public
[`DocumentRawHistoryUnavailableError`](../../packages/client-sdk/src/workflows/documents/syncPlan/syncContentKeys.ts)
reports the stable code `document_raw_history_epoch_unavailable` and numeric
`contentKeyEpoch`. Callers do not need to parse an integrity-error message, and
the failed recovery does not install partial document state. An absent bundle
cannot establish that distinction before its update is authenticated, so it
remains a poison incident instead of being reported as benign history
unavailability.

The raw consumer checks every referenced epoch before reporting unavailability
so a malformed bundle in the same page always takes poison-isolation precedence.
Within a multi-target bundle it likewise aggregates unreachable-target causes,
so integrity failures outrank an absent predecessor keyring regardless of target
order. Failures for a shared predecessor epoch are merged with the same priority
across [authorizing paths](../glossary/access.md#authorizing-container-path), so
an earlier unavailable path cannot hide a later integrity failure. Before
reporting an unavailable epoch, the client checks envelope, header, and key
integrity and decrypts every sibling whose content key is available
(`validateDecryptableRawHistorySiblings` in
[`syncResponseResult.ts`](../../packages/client-sdk/src/workflows/documents/sync/syncResponseResult.ts)).
Envelope, header, and key failures retain precedence over unavailability, while
import and dependency verdicts are skipped because a missing parent may belong
to an undecryptable sibling (so an unresolved dependency does not outrank
`DocumentRawHistoryUnavailableError`). Every encrypted record is structurally
parsed and checked against its authenticated header before any missing epoch can
be classified as benign unavailability. Every historical bundle's target list is
also recomputed and compared with its committed [target
hash](../glossary/keys.md#target-hash), and that hash plus the [link-set
manifest](../glossary/access.md#document-link-set-manifest) must match every
authenticated update header for the epoch.

When this error is derived using a cached [writer
projection](../glossary/sync.md#writer-projection), whether supplied by the
caller or returned by the API client, the client evicts and resolves that
projection once before exposing the error; a fresh projection may restore access
to retained predecessor keys. A raw pagination conflict never restarts or
resubmits the frozen cursor, including when the first attempt was built from
persisted projection state. Any raw-page validation failure is terminal for that
frozen cursor as well, including a plain importer error that does not carry a
specialized isolation type.

## Read-Only Consumers

Two consumers read raw history without changing the document. The
[founding view](../developer/client-sdk/document-history.md#founding-update)
reads the first page and replays only its first update.
[History verification](../developer/client-sdk/document-history.md#verifying-history)
drains every page and follows items 1 to 4 of the client contract. Items 5
and 6 apply to neither: they prove no pending delta, settle no row, and
install nothing. So they need no open store, sync lane, or write chain, and a
read that fails leaves the device as it was.

History verification
([`verifyDocumentHistory`](../../packages/client-sdk/src/workflows/documents/history/documentHistoryVerification.ts))
differs from the rotation preflight in these ways:

- **It compares where the preflight requires.** The preflight fails unless
  the rebuild covers the live history and equals it. Verification compares
  the two on the operations both hold, the meet of their versions, and
  reports a difference as `mismatch`. An edit the device has not sent and an
  update it has not pulled are outside the comparison. The rebuild's identity
  is taken from a document that holds exactly the meet's operations, so a
  forged operation whose dependency lies outside the meet cannot drop out of
  both replays unseen.
- **It judges recorded import voids again.** The preflight keeps every void
  this device recorded. A verifier asks whether the device's own history can
  be trusted, and an import void was decided against that history: a device
  started from a forged baseline voids the genuine updates for reusing ids it
  holds. Kept, those voids would leave the genuine updates out of the rebuild
  and let the forged baseline in. Only a void the payload alone decides, and
  one this device's runtime failed for good, stay void unread.
- **It records nothing.** It writes no void row, runtime attempt, cursor,
  sync failure, or rotation proof, and passes no deletion, abandon, or
  isolation handler.
- **Its read windows charge nothing.** Each page reads in a `history`
  [read window](../glossary/sync.md#loro-read-window). A death there counts
  toward no update and no rotation and isolates nothing, and a window the
  process outlives clears no attempt.
- **It keeps the rebuild budget.** The preflight lifts the judge's rebuild
  budget so that it defers nothing. Verification keeps the budget and reports
  a deferred or held update as `unsettled`.
- **It bounds the history.** A document with more than 20,000 updates is
  `too_large`, decided from the first page's count
  ([limits](../limits-hard.md#loro-runtime)).

Availability and poison keep their order. An unreachable epoch is
`epoch_key_unreachable`, carrying the `DocumentRawHistoryUnavailableError`;
a malformed bundle on the same page is `rejected` first.

Like the preflight, verification relies on a raw pull serving every retained
update, which
[`BaselineDominance`](../../formal/document-sync/BaselineDominance.md) checks as
`RawModeServesCompleteFrontier`. That holds for an honest server. A server
that leaves updates out is not detected: see the
[trust limits](../developer/client-sdk/document-history.md#trust-limits).

Its tests cover a device started from a forged baseline, with and without
recorded import voids of the genuine updates; an honest multi-page history
with direct and baseline-only ranges; an unsent edit; a history the device is
behind; an unreachable epoch, a malformed bundle, a repeated cursor, an
oversized history, an abort between pages, and an isolating scope, each
without durable change; and a store that edits and syncs while a raw page is
held open.

## Verification

Store-level tests cover honest recovery, forged remote baselines and
preinstalled unverified history,
malformed or missing historical bundles without durable mutation, unavailable
historical epochs, interrupted multi-page recovery, pre-rotation settlement of
pending local updates, forged-baseline-dependent edit isolation, rejection of
local history gaps no queued update carries, mixed-page poison precedence,
atomic checkpoint-gate rollback, a later recovery pruning a settled
baseline's segments from the tail, same-frontier tail-fork
rejection, encoding-neutral and binary/string history-identity separation,
unavailable-record/header poison precedence, unresolved-dependency
non-precedence over raw-history availability, stale and same-frontier-forked
in-memory checkpoint rejection,
page-two generic validation failure without resubmission,
caller-supplied and API-cached projection recovery, missing tail-row identity
rejection, blocked enqueue/save rejection across the recovery-generation fence,
persisted-cursor conflicts, cross-client consecutive rotation, and the
ordinary-sync request shape.

The bounded TLA+ model
[`RawHistoryRecovery.tla`](../../formal/document-sync/RawHistoryRecovery.tla)
explores arbitrary page assignment, ordinary/served/local checkpoint
classification, per-update validity, void and unsettled verdicts, epoch
availability, a bounded remote update arriving
between the preliminary and definitive pulls, and arbitrary preexisting
durable history for three updates, two epochs, and two pages.

In the model a served checkpoint stands for one served baseline segment. Its
local checkpoints (`queuedCheckpoints`) stand only for the local history
checkpoint a device installs (`document_history_checkpoints`), never for a
queued row, because nothing queues a baseline.

| Model action or state | Production implementation |
| --- | --- |
| `CommitPendingOrdinary` | identity-write-serialized bounded ordinary queue settlement only when every initial pending row belongs to the explicit `preliminaryProven` set |
| `ValidatePreliminaryPage` | the first complete raw pull validates every bounded page before ordinary provenance settlement can start |
| `ValidatePage` | [`rotationIncomingUpdateIsolation`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRawHistoryJudge.ts) plus scratch import and verified projection-state carry-forward in [`pullVerifiedRawHistoryForRotation`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRawHistoryPull.ts); invalid empty continuations fail instead of retrying |
| `VoidUpdates` | the voids `rotationIncomingUpdateIsolation` leaves out of the rebuild, recorded by [`RotationRawHistoryVoids`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRawHistoryJudge.ts) once the rebuild is proven |
| `AcceptedServedCheckpoints` / `RebuildCheckpoints` | served rotation baseline segments the judge accepted, held to their group rules by [`judgeServedBaselineGroups`](../../packages/client-sdk/src/data/documents/shared/sync/baselineGroupProgress.ts) and imported with each page through [`importSyncedDocumentUpdates`](../../packages/client-sdk/src/stores/documents/documentStore/sync/syncUpdateImport.ts), the import sync applies to the live document |
| `UnsettledUpdates` | [`assertRotationVerdictsSettled`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRawHistoryJudge.ts) fails the pass on a held or runtime-pending verdict |
| `RejectInexactHistory` | [`assertExactDocumentHistory`](../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationProvenance.ts) fails with unverified local history when the rebuild differs from the live history |
| `RejectPreliminaryUnavailablePage` / `RejectUnavailablePage` | `DocumentRawHistoryUnavailableError` after a present verified bundle cannot yield a key on either pull |
| `RejectPreliminaryInvalidPage` / `RejectInvalidPage` | poison isolation on either pull, which takes precedence over availability reporting |
| `VerifyOrdinaryProvenance` / `RejectUnverifiedLocalGap` | preliminary raw reconstruction plus exact full-history comparison proves queued deltas before settlement and rejects local history no served update or queued delta carries |
| `RejectUnprovenPendingAppend` | settlement compares every live ordinary row with the preliminary proven row identity and atomically aborts on sibling-pane additions or replacements |
| `AppendUnprovenLocalArtifactBeforeInstall` / `RejectUnprovenLocalArtifactBeforeInstall` | the guarded install detects and rejects ordinary rows or tails whose exact operation range is absent from the rebuild, including same-frontier forks, and preserves them for explicit recovery |
| `VerifyExactLocalHistoryBeforeInstall` / `ready` | final exact-history provenance is an explicit publication prerequisite inside the identity-write section |
| `ChangeGeneration` / `RejectChangedGeneration` | a document, domain, database, or trust-resolver swap invalidates collection and install |
| `RejectSupersededInstall` | a newer durable record or checkpoint lacking the stored operation-log prefix rejects and rolls back the guarded install |
| `AppendCheckpointArtifact` | a local history checkpoint written before the install transaction acquires its write lock; the atomic install ([`installRebuiltDocument`](../../packages/client-sdk/src/stores/documents/documentStore/history/historyRebuild.ts)) replaces it without importing it as history |
| `BeginBlockedWriter` / `CommitBlockedWriterBeforeRecovery` | a writer that wins the queue before recovery becomes an unverified artifact and atomically aborts publication |
| `FinishBlockedWriterAfterRecovery` / `blockedWriterFence` | recovery advances the durable generation, so a writer that captured the prior generation is rejected; the model fault control disables this check and lets its stale checkpoint overwrite recovered history |
| `PublishRecovery` | identity-write-serialized final verification and guarded `installRebuiltDocument`, including commit-time generation revalidation and atomic replacement of the local history checkpoint and its covered tail |
| `ordinaryUpdates` | raw decrypted updates that are not rotation baseline segments |
| `initialQueuedCheckpoints` | the local history checkpoint installed on this device, which the raw pull never serves and the rebuild never imports |

The checked invariants require that:

- every preliminary page passes integrity and availability validation before
  local settlement;
- every initially pending row belongs to the retained preliminary-proven set
  before settlement;
- definitive raw collection starts only after settlement, and publication only
  from the exact-history-proven `ready` state;
- incomplete or failed recovery preserves the old durable history;
- successful recovery contains exactly the history a sync pass applies, every
  retained ordinary update and accepted served checkpoint and no void update,
  and retires every local checkpoint artifact;
- every failure has a cause in the recovery's inputs, never a void update or
  a served checkpoint sync applied;
- scratch state never holds a checkpoint installed on this device,
  a voided one, or one whose verdict is unsettled, and checkpoint artifacts
  appended during collection survive every failure or retire with the
  successful transaction;
- unverified local history never publishes;
- the scratch rebuild never replaces a superseding pane's winner, and the
  captured runtime generation never publishes after it changes;
- a blocked writer never crosses the durable recovery-generation fence;
- the reported unavailable epoch is the deterministic lowest missing epoch on
  the failing page, and invalid updates are never mislabeled as availability
  failures.
