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
([`DocumentSessionLifecycle.DeferredBirth`](../../../packages/core/crates/tearleads-engine/src/editing/session_state.rs))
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
| `QueueEdit` / `DeferEdit` | [`persist_session_delta`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs), [`build_history_row`](../../../packages/core/crates/tearleads-engine/src/editing/session_persist.rs), [`append_history_updates`](../../../packages/core/crates/tearleads-client/src/repos/history/history.rs), and [`upsert_document`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) |
| `QueueRetainedTail` | [`settle_deferred_initial_update`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs), or [`release_held_birth`](../../../packages/core/crates/tearleads-engine/src/editing/held_births.rs) once the wait has run out, after creation with [`DocumentSessionLifecycle.DeferredBirth`](../../../packages/core/crates/tearleads-engine/src/editing/session_state.rs) left the marker at [`empty_version_vector`](../../../packages/core/crates/tearleads-engine/src/crdt/version_vectors.rs) |
| `CapturePreparation` | [`enter_push_or_pull_pass`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_settle.rs) capturing the document frontier and queued local coverage before dispatching a push |
| `MaterializeCapturedTail` | [`persist_session_delta`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) and [`append_history_updates`](../../../packages/core/crates/tearleads-client/src/repos/history/history.rs) exporting and durably enqueuing an uncovered captured delta inside [`run_in_savepoint`](../../../packages/core/crates/tearleads-client/src/repos/mod.rs) |
| `AbortStalePreparation` | [`DocumentSessionManager`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) and [`refresh_session_from_storage`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) abandoning stale in-memory publication when storage identity or recovery generation changed |
| `PlanMarkerPersist` / `StartMarkerPersist` / `CompleteLiveMarkerPersist` | [`push_queued_document_updates`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs), [`settle_push_success`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs), and [`upsert_document`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) claiming a serialized savepoint (`run_in_savepoint`) before advancing the marker |
| `CompleteStaleMarkerPersist` | a claimed marker mutation ([`runSerializedSqlMutation`](../../../packages/client-sdk/src/data/sqlite/sqlExec.ts) / `run_in_savepoint`) returning after reset, while [`sync_refresh_all`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) suppresses stale in-memory publication on the replacement generation |
| `ResetReinitialize` | [`clear_remote_sync_state`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs) and [`DocumentSessionManager`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) clearing or replacing live sessions and bumping the recovery generation |
| `BeginSyncResponse` | [`DocumentSyncStepMachine`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs) and [`judge_and_apply_pulled_document_page`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) binding each sync attempt to the document identity and access/keying context |
| `ValidateIncomingResponse` | [`judge_pulled_updates_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs) verifying write headers, decrypting under committed content keys, and scratch-importing updates before storage commit |
| `RejectIsolatedIncomingResponse` / `InvalidResponseCannotAdvance` | [`judge_and_apply_pulled_document_page`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) and [`set_document_sync_failure`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) recording blocked sync state without applying response-derived document or cursor progress |
| `Relink` / `StartedDurableOpSerializesRelink` | [`relink_document`](../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs), [`mark_relinked_elsewhere`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs), and `run_in_savepoint` serializing container/identity mutations against in-flight durable writes |
| `StartResponseDurableOp` | [`commit_pulled_page_to_storage`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) and `settle_push_success` rechecking bound document identity inside `run_in_savepoint` / `runSerializedSqlMutation` before writing |
| `PublishedHistoryIsDurable` / `PublishUncommittedResponse` | `judge_and_apply_pulled_document_page` isolates incoming history on a scratch `LoroDoc` until `commit_pulled_page_to_storage` commits inside `run_in_savepoint`, then `sync_refresh_all` and `refresh_session_from_storage` publish durable history into live sessions |
| `CompleteLiveResponsePersist` / `CompleteLiveDeletion` | `sync_refresh_all`, [`close_session`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs), and [`delete_document_core`](../../../packages/core/crates/tearleads-runtime/src/documents/commands_doc_lifecycle.rs) publishing committed response or deletion state only to matching live sessions |
| `CompleteStaleResponseDurableOp` | a claimed response persist or deletion (`runSerializedSqlMutation` / `run_in_savepoint`) returning after reset, followed by no additional in-memory publication into the replacement session |
| `CancelOrIgnoreResponse` | [`finalize_sync`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_finalize.rs) and [`settle_outgoing_pass_and_decide_rearm`](../../../packages/core/crates/tearleads-client/src/sync/settlement.rs) returning and re-arming without response-derived snapshot, marker, or queue mutation |
| `CompleteCapturedPass` | `enter_push_or_pull_pass` and [`list_queued_history_updates`](../../../packages/core/crates/tearleads-client/src/repos/history/history_queries.rs) completing a clean pass when no queued local tail remains |
| `CompactHistory` | [`compact_deferred_tail_cas`](../../../packages/core/crates/tearleads-engine/src/sync/documents/tail_settlement.rs) and [`compact_document_history_cas`](../../../packages/core/crates/tearleads-client/src/repos/history/history.rs) deleting only covered [`document_history_updates`](../../../packages/core/crates/tearleads-client/src/schema/tables/documents.rs) rows whose `update_id` is null, so a queued update survives a checkpoint that covers it |
| `queued` under a send-time merge | [`coalesce_queued_local_updates`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_queue_merge.rs) replacing a run of queued rows through [`replace_queued_history_updates`](../../../packages/core/crates/tearleads-client/src/repos/history/history.rs) with one row under a fresh id that holds exactly the members' operations; `queued` is a set of operations, so the merge leaves it, the marker, and the persisted base unchanged (checked in the Outgoing Queue Merge model) |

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
