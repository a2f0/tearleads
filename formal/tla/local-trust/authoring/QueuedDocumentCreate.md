# Queued document creation after local purge

[`QueuedDocumentCreate.tla`](./QueuedDocumentCreate.tla) models a local document
store retained in the import queue after empty-trash deletes its durable row.
The store must check that row before beginning remote creation. If another
generation replaces the store while that read is pending, the old result must
not clear the replacement. Once started, the create may carry the document's
one queued row as its seed. The row may leave the queue only when the
server holds its content. A peer may edit the document after the create
commits; settling the seed skips the pass's pull, so a hint for that edit must
survive even when it arrives before the store holds the document's id. A
folder's metadata document is created the same way, with its first metadata
update as the seed, so the seams below name both lanes.

| Model action or predicate | Production seam |
| --- | --- |
| `Purge` | [`delete_document_core`](../../../../packages/core/crates/tearleads-runtime/src/documents/commands_doc_lifecycle.rs) deletes the durable document through [`delete_document_local_records`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs) and [`delete_document_projections`](../../../../packages/core/crates/tearleads-engine/src/materializer.rs) and drops pending lanes (`drop_document_lanes`, `cancel_inflight_document_op`) |
| `ReadDurableRow` | [`prepare_local_doc_promotion`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs) loads the durable row via [`get_document`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs) before `create_document_on_server` |
| `ReplaceGeneration` | The live open session or stored document row changes while promotion or [`refresh_session_from_storage`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) is pending |
| `CheckCurrentGeneration` | [`persist_promoted_local_document`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs) re-reads the durable row inside its savepoint and returns `LocalDocumentPromoteOutcome.AlreadyAssigned` if the row was deleted or already assigned; [`persist_session_delta`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) checks the stored snapshot frontier inside its savepoint |
| `Discard` | [`DocumentSessionManager.sync_refresh_all`](../../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) closes open sessions whose durable row was deleted, and `delete_document_core` drops pending lanes (`drop_document_lanes`) and cancels in-flight operations (`cancel_inflight_document_op`) |
| `Start` | [`promote_local_document_in_container`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs) proceeds to [`create_document_on_server`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_write_http.rs) |
| `PurgedQueueDoesNotStart` | `prepare_local_doc_promotion` returns `LocalDocumentPromoteOutcome.AlreadyAssigned` without creating when the queued attempt observes a missing row |
| `ReplacementStoreSurvives` | `persist_promoted_local_document` and `DocumentSessionManager.sync_refresh_all` prevent an obsolete read from clearing or overwriting a newer durable record |
| `SubmitSeeded` | `promote_local_document_in_container` sends [`build_initial_seed_update_for_local_doc`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push_seed.rs) as `initialSync`; [`runCreateDocumentWorkflow`](../../../../packages/api/src/workflows/documents/mutations/createDocument.ts) commits it with [`commitDocumentCreateSeedInTransaction`](../../../../packages/api/src/workflows/documents/mutations/createDocument.ts) in the create transaction |
| `SubmitPlain` | `promote_local_document_in_container` submits a plain create when [`snapshot_initial_seed_for_local_doc`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push_seed.rs) captures no single eligible seed, and retries once after evicting a stale primed container projection |
| `Settle` / `RequireSeedAcknowledgement` | [`verify_initial_sync_ack_json`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_write_http.rs) checks that `acceptedOutgoingUpdateIds` names the exact sent seed update, and [`finalize_promoted_local_document`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs) calls [`settle_committed_initial_seed_update`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push_seed.rs) only when acknowledged |
| `Adopt` / `KeepSeedOnAdoption` | [`adopt_conflicted_document_manifest`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs) adopts the remote document without calling `settle_committed_initial_seed_update`, leaving the seed row queued |
| `SyncQueuedRow` | the queued row syncs through [`push_queued_document_updates`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs); a seed already stored under its id fails [`assertRetryUpdateMatchesAcceptedContent`](../../../../packages/api/src/workflows/documents/mutations/outgoingUpdateVerification.ts) because the row is encrypted again, and [`finish_update_id_conflict_recovery`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_finalize.rs) or [`rekey_sent_updates_after_conflict`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs) settles or re-keys it after a recovery pull |
| `SyncQueuedRow` after a merge | [`coalesce_queued_local_updates`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_queue_merge.rs) runs inside [`DocumentSyncStepMachine`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_settle.rs) before pushing, so a seed left queued may be merged with later rows into one row under a fresh id ([`replace_queued_history_updates`](../../../../packages/core/crates/tearleads-client/src/repos/history/history.rs)); the merged row settles only when `acceptedOutgoingUpdateIds` names its own id (`settle_push_success`), and a server copy under the seed id only duplicates operations |
| `PeerEdit` / `KeepPlannedIdHints` | [`apply_server_hint_message`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) records `WsServerMessage.DocumentUpdateCreated` hints and [`apply_ws_frame_effects`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs) evicts cached projections and triggers document sync; for folder creates, [`apply_intent_replay_success`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) requests metadata sync via `request_metadata_document_sync` whenever queued metadata updates remain |
| `IdInstalled` | `persist_promoted_local_document` installs the remote document id in `documents` and `document_projection` |
| `ClearOnlyConsumedSignal` | `apply_intent_replay_success` skips follow-up document sync only when `list_queued_history_updates` is empty after commit, and [`WasmSyncRuntime.is_document_covered_by_listing`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) never skips while revalidations (`find_document_listing_revalidation`) or queued updates remain |
| `Pull` | `WasmSyncRuntime.is_document_covered_by_listing` is false unless realtime is acknowledged and no revalidation or queued work is pending, so [`DocumentSyncStepMachine`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs) pulls |
| `PeerEditIsPulled` | `DocumentSyncStepMachine` pulls remote edits (`DrainPullPagesStep`), or `apply_ws_frame_effects` schedules a pass when a realtime `WsServerMessage.DocumentUpdateCreated` hint arrives |
| `SettledSeedIsCommitted` | `apply_intent_replay_success` re-lists queued rows (`list_queued_history_updates`) only after `finalize_promoted_local_document` commits the savepoint |
| `SeedCommitsWithDocument` | `commitDocumentCreateSeedInTransaction` runs inside the create's `db.transaction` |
| `SubmitDeferred` | [`DocumentSessionManager.settle_deferred_initial_update`](../../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) lifts a deferred-birth hold to enqueue the initial update, and [`upload_and_bind_document_attachment`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs) accepts a carried `documentSync` payload (`AttachmentUploadInput`) |
| `CarryInBind` / `CarryCommitsWithBinding` | [`bind_with_document_version_retries`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload_bind.rs) sends the row as `documentSync`; [`bindBlobAttachmentTransaction`](../../../../packages/api/src/workflows/blobs/mutations/bind.ts) runs [`appendCarriedSyncAndFinalizeBind`](../../../../packages/api/src/workflows/blobs/mutations/bind.ts) after [`storeVerifiedAttachmentBindingInTransaction`](../../../../packages/api/src/access/shared/internal/attachmentBindingStore.ts) in one transaction, and [`lockSyncDocumentWriteFrontier`](../../../../packages/api/src/workflows/documents/mutations/syncWriteFrontier.ts) refuses (`requireHeldHeads`) a head the bind did not lock |
| `BindPlain` | [`is_refused_carried_bind`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_types.rs) classifies client refusals (400, 403, 404 or 409, other than `attachment_document_changed` or `attachment_access_state_stale`) and `bind_with_document_version_retries` binds once more without the row |
| `SettleCarry` / `RequireCarryAcknowledgement` | [`assert_bind_ack_matches`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload_bind.rs) validates the bind acknowledgement (`BlobAttachmentBindAck`), and [`persist_bound_attachment`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs) commits the bound attachment before any carried `documentSync` acknowledgement is settled |
| `SyncWaitsForBind` / `CarriedContentNamesBoundAttachment` | `WasmSyncRuntime.is_document_covered_by_listing` returns false while `document_pending_attachments` is non-empty, and [`has_durable_attachment_work`](../../../../packages/core/crates/tearleads-runtime/src/documents/commands_documents.rs) / [`UploadPendingAttachmentsStep`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs) drives pending binds and triggers `DocumentSyncStepMachine` retry rounds when needed |

The model bounds one document, one queued attempt, one attachment bind, and two
store generations. Two negative controls separately disable the durable-row
guard and generation guard; TLC must detect the corresponding safety violation.
Two more settle the seed on a plain acknowledgement and drop it on adoption;
both break `SettledSeedIsCommitted`. The last two drop a hint for the submitted
id before the response installs it, and let seed settlement clear a signal
raised after submission; both break `PeerEditIsPulled`. The implementation
regressions are in
[`tests_delete_cleanup.rs`](../../../../packages/core/crates/tearleads-runtime/src/documents/tests_delete_cleanup.rs),
[`sync_document_flow_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_document_flow_tests.rs),
and
[`sync_document_guards_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_document_guards_tests.rs).

A document whose first update waits for its only attachment's bind maps onto the
same actions: `upload_and_bind_document_attachment` carries that update on
`documentSync`, `bind_with_document_version_retries` settles it only when the
bind's acknowledgement names it (`RequireSeedAcknowledgement`), and a refused
carry binds plainly so the row syncs as an ordinary update (`SubmitPlain`,
`SyncQueuedRow`). The tests are in
[`sync_attachments_upload_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_tests.rs).

The durable read and its continuation are separate actions. Purge can happen
before, during, or after them. The no-create guarantee covers a purge visible to
that read, including a note deleted while waiting in a long import queue. A purge
after the read or after network submission requires separate coordination; this
model does not claim cancellation of an in-flight create or atomicity between
local deletion and remote creation. It abstracts SQL transactions, signing,
network results, and remote identity adoption.
