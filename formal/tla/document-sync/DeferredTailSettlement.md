# Deferred Document-Tail Settlement Mapping

[`document-sync/DeferredTailSettlement.tla`](./DeferredTailSettlement.tla)
models the device-first outgoing-delta marker across local edits, durable queue
writes, restarts, sync preparation, server acceptance, incoming updates, and a
final clean skip. The marker may safely lag the stored content frontier while
durable pending rows semantically cover the difference. For conservative crash
analysis, the model permits a durable remote-origin tail append before record
marker publication. Production commits the incoming tail and continuation in
one guarded SQL mutation; the split adds intermediate states with extra
durable content but no live publication. Restart restores the marker from the
persisted base extended across surviving remote-origin rows: their provenance
proves the server holds them. Accepted local-origin rows remain eligible for
idempotent re-send if their marker was not persisted. Before queued rows may
be submitted and deleted, the document lane must make that accounting durable:

1. synchronously capture the snapshot frontier, then merge the in-memory base
   and every semantically connected durable queued end vector;
2. if the merged coverage does not reach that capture, enqueue the captured
   base-to-frontier delta;
3. freeze the covered marker before persistence adapter awaits, claim the
   guarded durable mutation for that exact value, then merge it into the live
   in-memory marker on success;
4. then submit and atomically settle any accepted subset of queued rows.

The response is bound to the document identity and access/keying context used
by the pass. After all pre-adapter awaits, `canStartDurableMutation` rechecks
the generation and complete request context immediately before
[`runSerializedSqlMutation`](../../../packages/client-sdk/src/data/sqlite/sqlExec.ts)
claims the captured executor's mutation queue. The model linearizes the fixed
marker, settlement, or deletion effect at that guarded `Start` transition. A
synchronous reset may then replace the live generation before the queued
mutation returns, but the post-await check suppresses replacement in-memory
publication, effect callbacks, and store removal.

Incoming updates pass an all-or-nothing gate before effects. Production
authenticates/decrypts, then scratch-imports. Bounded leave-one-out covers
checkpoints and deltas, retains sibling batches, and names one poison only when
unambiguous. Duplicate IDs, missing dependencies, oversized retries, and
multi-failure decrypt/key epochs use unknown batch attribution. Nested errors
report; batch causes hide attribution. `responseWellFormed` abstracts rejection;
CAS clearing and diagnostics stay code-tested.

On the same executor, replacement mutations queue behind the already-claimed
operation and therefore observe its ordering. If reset installs a different
executor, the captured operation finishes on the old one. The model takes the
conservative shared-durable-state branch: reset may load the already-linearized
effect, but stale completion itself cannot mutate the replacement generation.

Relink and security-context writes use the same identity-write chain. If relink
A -> B wins before a deletion for A starts, the stale deletion is consumed
without a durable operation. If deletion starts first, relink cannot overtake
it; the deletion completes in A's claimed queue position before the queued
relink proceeds. In neither ordering can the deletion remove live B.

Preparation and response continuations additionally capture one immutable
document-store generation: the live document object, domain scope, SQLite
executor, and projection-key resolver. Reset/reinitialize may replace that
generation during any await. An enqueue, marker persist, response persist, or
deletion that claimed its durable queue position may still complete. The model
updates durable snapshot, marker, settlement, and presence at guarded start,
keeps post-reset returns as explicit stale-completion transitions, and
separates durable presence from live in-memory presence. Reset may load those
ordered durable effects; the later stale completion publishes nothing further.

Incoming history remains in an isolated fork until the durable continuation
claim succeeds. Only then does the still-current store import it into the live
CRDT and publish it. A rejected claim reloads the winning durable state without
exposing the rejected candidate as the editor's next authoring basis. Pending
local writes retain their optimistic text until they settle. The model's
`PublishedHistoryIsDurable` invariant makes this boundary explicit; disabling
`RequireDurablePublication` enables `PublishUncommittedResponse` and violates it.
The SQL regression tests cover a continuation CAS loss and an adapter paused
before the claim; the model abstracts the rejected claim as a cancelled response.

An edit that lands after capture belongs to the next outgoing frontier. A
normal write durably queues its delta and requests a coalesced pass; an
intentionally deferred write remains behind the marker as a visible retained
tail. Neither is silently included in the already-captured frontier.

A file import defers its birth the same way. Creation commits the record and
birth checkpoint with the marker at the empty version and nothing queued, which
is `DeferEdit` from `Init`; the attach that follows is a `QueueEdit` whose delta
carries the birth, so the file costs one update. If that attach does not land,
`QueueRetainedTail` durably queues the retained tail with no new operation and
requests a pass. Production also holds scheduled passes
([`canRunScheduledSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/index.ts))
until that attach settles, a write advances the marker, the store resets, or its
initialization fails, so no pass ships the birth on its own. A hold only removes
interleavings; the model keeps `Prime` enabled, so it checks the
pass-before-attach order as well. Before lifting the hold, production reloads
durable history if the live document holds operations the record frontier does
not, and reinitializes the store if that reload fails, so a failed attach whose
rollback could not run never ships its slot. The model's
`PublishedHistoryIsDurable` keeps that precondition throughout.

The abstraction maps to production at these seams:

| Model action or predicate | Production implementation |
| --- | --- |
| `QueueEdit` / `DeferEdit` | [`pendingDeltaSinceBase`](../../../packages/client-sdk/src/stores/documents/documentStore/persistence.ts), `enqueuePendingUpdate`, [`persistDocument`](../../../packages/client-sdk/src/stores/documents/documentStore/persistence.ts), and `advancePendingBaseVersion` |
| `QueueRetainedTail` | [`settleDeferredInitialUpdate`](../../../packages/client-sdk/src/stores/documents/documentStore/initialization/deferredInitialUpdate.ts) after the first attach on a store opened with `deferInitialUpdate`, whose creation left the marker at [`emptyVersionVector`](../../../packages/loro/src/document.ts) |
| `CapturePreparation` | [`prepareDocumentOutgoingCoverage`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncOutgoingCoverage.ts) using [`extendDocumentVersionCoverage`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/versionCoverage.ts) before its first await |
| `MaterializeCapturedTail` | `prepareDocumentOutgoingCoverage` exporting and durably enqueuing an uncovered captured delta, whether its capture stays live or becomes stale; the enqueue (`unlessQueued`) inserts nothing when a queued local row already holds the same bytes, as when a local write's row committed after the pass listed the queue, which leaves `queued` as the model's union does |
| `AbortStalePreparation` | post-enqueue generation checks in `prepareDocumentOutgoingCoverage` returning without marker publication; an enqueue already submitted to persistence may still finish |
| `PlanMarkerPersist` / `StartMarkerPersist` / `CompleteLiveMarkerPersist` | freezing `nextBaseVersion` before adapter awaits, the later successful `canStartDurableMutation` check and mutation claim, and post-await non-null persistence result in `prepareDocumentOutgoingCoverage` |
| `CompleteStaleMarkerPersist` | a claimed marker mutation (`runSerializedSqlMutation`) returning after reset, with a null persistence result suppressing replacement-store publication and effects |
| `ResetReinitialize` | replacement of any [`DocumentStoreSyncGeneration`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncGeneration.ts) identity: `currentDoc`, `domainScope`, `execSql`, or `resolveProjectionUserKey` |
| `BeginSyncResponse` | [`captureDocumentStoreSyncGeneration`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncGeneration.ts) plus the sync attempt's plan and captured `currentRecord` identity/access/keying context |
| `ValidateIncomingResponse` | required `SyncRemoteDocumentRequest.validateIncomingUpdates`, normally [`validateDocumentSyncUpdateImports`](../../../packages/client-sdk/src/data/documents/shared/sync/documentSyncImportVerdicts.ts), after authenticated decryption and before the caller can persist the response; scratch imports free their WASM-backed documents deterministically |
| `RejectIsolatedIncomingResponse` / `InvalidResponseCannotAdvance` | [`DocumentSyncUpdateIsolationError`](../../../packages/client-sdk/src/data/documents/shared/sync/documentSyncUpdateIsolation.ts) handling plus [`documentIncomingUpdateIsolationFailureHandler`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncShared.ts), which records the blocked scope without applying response-derived document or sync progress |
| `Relink` / `StartedDurableOpSerializesRelink` | document-id, container, access, and keying-context writes sharing [`chainIdentityWrite`](../../../packages/client-sdk/src/stores/documents/documentStore/identityWriteChain.ts), so none can overtake a durable operation that already started there |
| `StartResponseDurableOp` | `canStartDurableMutation` rechecking generation and [`documentSyncContextMatches`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncUpdateImport.ts) immediately before `runSerializedSqlMutation` claims the persistence or deletion queue |
| `PublishedHistoryIsDurable` / `PublishUncommittedResponse` | [`persistSyncedDocument`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncFinalize.ts) isolates incoming history until [`saveDocumentRecord`](../../../packages/client-sdk/src/stores/documents/documentStore/persistence.ts) succeeds, then [`applyIncomingSyncedUpdates`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncUpdateImport.ts) and [`publishPersistedDocument`](../../../packages/client-sdk/src/stores/documents/documentStore/persistence.ts) publish the committed result |
| `CompleteLiveResponsePersist` / `CompleteLiveDeletion` | the post-await generation check allowing response publication or [`markDocumentStoreRemoved`](../../../packages/client-sdk/src/stores/documents/documentStore/state.ts) only into the still-matching generation |
| `CompleteStaleResponseDurableOp` | a claimed response persist or deletion (`runSerializedSqlMutation`) returning after reset, followed by no additional in-memory publication or effect callback on the replacement store |
| `CancelOrIgnoreResponse` | response cancellation or [`finalizeDocumentSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncFinalize.ts) returning and re-arming without response-derived snapshot, marker, or queue mutation |
| `CompleteCapturedPass` | [`shouldSkipCleanScheduledDocumentSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncShared.ts) after outgoing coverage preparation |
| `CompactHistory` | `replaceDocumentHistoryCheckpoint` deleting only covered [`documentHistoryUpdates`](../../../packages/client-sdk/src/data/sqlite/schema/documentRecordSchema.ts) rows whose `updateId` is null, so a queued update survives a checkpoint that covers it |
| `queued` under a send-time merge | [`mergeQueuedDocumentUpdates`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncQueueMerge.ts) replacing a run of queued rows through `replaceQueuedPendingUpdates` with one row under a fresh id that holds exactly the members' operations; `queued` is a set of operations, so the merge leaves it, the marker, and the persisted base unchanged (checked in the Outgoing Queue Merge model) |

TLC explores restarts before and after both durable preparation steps, every
partial/all queued-settlement ordering, ordinary edits that re-export an older
deferred operation, ordinary and deliberately deferred edits after capture,
a deferred birth whose attach fails and queues the retained tail on its own,
an incoming update concurrent with a retained local tail, reset/reinitialize
before a guarded operation starts and while marker persistence, response
persistence, or deletion is already awaiting physical completion, and relink
on either side of that serialized start. This includes an authoritative
deletion captured for A followed by relink A -> B before the deletion callback
obtains the identity-write chain. The invariants and temporal properties
require that:

- remote history becomes visible only after its durable claim succeeds;
- persisted and in-memory marker coverage never outrun the union of accepted
  and durably queued operations;
- every snapshot operation is accepted, durably queued, or still retained by
  the base-to-snapshot tail;
- a prepared or completed pass has no tail through its captured frontier;
- the frontier certified by a completed pass is fully materialized upstream,
  while newer operations remain durably queued or retained;
- every marker or response publication matched the captured generation and
  identity/access context at its post-await publication check;
- every durable mutation start passed its adjacent generation/context guard;
- a stale completion returns but cannot publish into replacement snapshot,
  marker, presence, identity, or effects;
- same-generation relink cannot overtake an active identity-chain operation;
- an authoritative deletion can remove only the store whose live generation
  and full identity/access context match the deletion request;
- ignoring a response that was stale before its guarded start cannot mutate
  snapshot, markers, or queue, while stale preparation may retain/add coverage;
- an incoming response that fails isolated validation cannot append history,
  settle queued rows, advance markers, or mutate the live snapshot, including a
  malformed deletion response, which the server may send like any other;
- a stale deletion captured for A cannot remove a relinked live B store;
- user-discarded local state has no queued or retained work, while an accepted
  authoritative remote deletion is tracked separately as a terminal state.

In edited copies of the model (these guards are not constants, so they have no
registered negative controls), relaxing the durable queue-claim guard violates
`DurableStartRequiresLiveContext`; relaxing the publication guard violates
`AllPublicationsMatchContext`. Publishing from a stale completion violates
`StaleDurableCompletionCannotPublish`, while letting relink overtake a claimed
chain task violates `StartedDurableOpSerializesRelink`. Relaxing either
deletion publication guard violates `AllPublicationsMatchContext`, letting an
unvalidated response start a durable operation violates
`DurableStartRequiresLiveContext`, and letting a stale deletion remove the live
store violates `StaleDeletionCannotRemoveLiveDocument`. These checks are
independent from the tail-accounting invariants. The response generator emits
malformed deletions as well as malformed updates, so validation is not honest
by construction for deletions; `ValidateDeletions = FALSE` lets a malformed
deletion through and violates `InvalidResponseCannotAdvance`, a registered
negative control.

The local update log stores each queued update as its local history tail row,
so a checkpoint can cover an operation that is still queued. Settlement clears
the row's `update_id`; only then may compaction delete it. Disabling
`CompactionSparesQueued` lets `CompactHistory` delete covered queued rows and
violates `WorkingAccountingSound`: the marker already counts the operation,
but nothing durable still sends it.

The checked configuration uses two abstract operations, two document
identity/access contexts, and two non-reused store generations, exploring
8,121,966 generated and 1,257,712 distinct states at depth 43. Set union
stands in for semantic version-vector merge, and each queued operation stands in
for the coverage carried by one or more durable pending rows. A same-document
key rotation is a new model identity even when its remote UUID is unchanged; key
derivation and cross-identity content migration remain outside this abstraction.
The `authoritativelyDeleted` bit distinguishes a matched upstream deletion from
a user discard so the tail-safety property does not reinterpret server deletion
semantics. The production tests remain responsible for Loro version-vector
decoding, partial-start/end continuity, full-history checkpoint coverage, SQL
transactionality, update payload bytes, and sync-coordinator scheduling. This is
exhaustive bounded model checking, not an unbounded proof.
