# Attachment re-add reconciliation

[`AttachmentReaddReconcile.tla`](./AttachmentReaddReconcile.tla) models a slot
this device removed from a synced document while its detach marker is still
pending, and the slot coming back. The marker's copy is bound, or never bound
because it replaced a bound copy offline; the slot's binding is then that
earlier copy's, as it is when the removal overtook a download of another
device's replacement. Another device re-adds the slot with the same bytes or
with other bytes: it binds first and pushes the content update that records
the slot in the same sync pass, so its binding can be listed here before
committed history has the slot. A pane on this database, or a pulled merge,
can record the slot again with no new binding, and a pane can stage a re-add
whose commit fails and rolls back. The detach pass checks, dispatches, and
settles in separate steps, after a pull or after a clean pass that skipped
it, and a restart can stop it between any two of them.

| Model action or predicate | Production seam |
| --- | --- |
| `Settle` / `RowAfter` | [`transition_removed_slot_detach`](../../../packages/core/crates/tearleads-client/src/subsystems/documents.rs) computes `RemovedSlotDetachState` and `RemovedSlotSightingWrite` (applied by [`persist_detach_sighting_writes`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_attach_detach.rs)), while [`persist_attachment_projections_in_tx`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) reconciles `document_attachment_blob_projection` (`detached_at`) and `document_pending_attachments` rows |
| `From` / `OwnBindingOnly` / `DetachSighted` | [`DetachRemovedSlotsStep.drive_slots`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) and [`reconcile_removed_attachment_slots`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/detach.rs) inspect active bindings from `list_document_attachments` and defer any `RemovedSlotDetachState.Refused` binding (`attachment_document_changed`) until a newer version confirms the slot stays removed |
| `View` / `SettleOnCommitted` | [`DetachRemovedSlotsStep.start_detach`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) reads persisted document history via [`reconstruct_document_from_storage`](../../../packages/core/crates/tearleads-engine/src/sync/documents/tail_settlement.rs) rather than unstaged session edits, and [`persist_session_delta`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) runs `persist_attachment_projections_in_tx` in the same SQLite savepoint as the history update |
| `ReaddBind` / `ReaddPush` / `Pull` | another device's upload lane binds ([`UploadPendingAttachmentsStep.step`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs)), then [`DocumentSyncStepMachine.step`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs) pushes; this device pulls and applies updates through [`judge_and_apply_pulled_document_page`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) before re-checking removed slots |
| `Resurrect` | another edit's [`persist_session_delta`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs), or a pulled update's [`judge_and_apply_pulled_document_page`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs), recording the slot again (`record_attachment_slots`) |
| `Stage` / `Rollback` | a session's staged attach or replace in [`DocumentSessionManager.apply_edit_request`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) whose `persist_session_delta` savepoint fails |
| `Check` | [`DetachRemovedSlotsStep.step`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) and `reconcile_removed_attachment_slots` list bindings fresh (`parse_document_attachments_list`) and settle absent slots before any detach |
| `Land` | [`DetachRemovedSlotsStep.sign_and_build_detach`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) and [`post_blob_attachment_detach`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_http.rs) send a signed detach (`sign_blob_attachment_detach_event`) naming the listed binding at the pass's synced document version; the server refuses an inactive one, one whose version lacks a committed op, and one while the binding's bind version holds an op not yet committed |
| `SettleAfter` / `RecheckAfterDetach` | [`DetachRemovedSlotsStep.handle_detach_post`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) verifies the ack (`verify_blob_attachment_detach_ack`), transitions via `transition_removed_slot_detach` (`RemovedSlotDetachEvent.Settled`), and persists sighting writes via `persist_detach_sighting_writes` |
| `Restart` / `RestartRebinds` | [`WasmSyncRuntime.enqueue_durable_pending_syncs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) and [`RecoverDetachedAttachmentsStepMachine`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_recover.rs) / [`persist_recovered_attachment_slot`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_recover_support.rs) restore durable attachment state across restarts and re-queue held or recoverable bytes |
| `Upload` | the upload lane binds the requeued held bytes, listing the slot's binding first because [`UploadPendingAttachmentsStep.step_start_round`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs) never treats a `PendingAttachmentRecord.requeued` row as fresh |
| `Reclaim` | [`delete_unused_files`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/unused_files.rs) deletes only queued bytes (`list_orphan_blob_reclaims` / `acknowledge_orphan_blob_reclaim`), and [`is_storage_key_referenced_by_any_attachment`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) keeps those that a held or pending row references |

The finite model bounds one slot, its marker copy, one other device's re-add,
one merge, and one restart. It abstracts the pane's live document: every pane
lists a marker for a slot its document lacks or a detached row its document
records, and the catch-up reload that lets the upload lane see a rebound slot
is the step between `SettleAfter` and `Upload`. It does not model a second
removal of a re-added slot, which starts a fresh marker.

Two windows remain outside it. `Pull` brings a re-add's content update once
its bind is listed, since the other device pushes it in the same sync pass; a
device whose push has not reached the server by the time this device's
requested pull completes, because it was lost between bind and push or is
slower than that pull, has its binding detached. And a merge of a concurrent edit
that records the slot again, pulled only after the detach landed and the
recheck dropped the copy, leaves the slot with no binding until a device that
holds the bytes binds them; the pass before this change detached and dropped
the same way.

`ReaddedSameStaysBound` allows one benign outcome. When another device binds
and pushes a same-bytes re-add between this device's detach landing and its
recheck, or before a restart that cannot tell whether a detach landed, this
device requeues its identical copy, and its upload replaces the other
binding. The slot keeps the same bytes and a binding; the other device
downloads the copy again.

Liveness assumes the pass, the push, the pull, the detach, the upload, and
the reclaim eventually run; it does not promise progress while permanently
offline. Negative controls detach whatever binding is active, never detach a
binding sighted before a pull, revive a copy at startup, skip the recheck
after the detach, and settle on a live document that holds a staged re-add.
The Rust engine and WASM runtime regressions in
[`wave8b_more_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/trust/wave8b_more_tests.rs),
[`step_attach_recover_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_recover_tests.rs),
[`sync_attachments_hydrate_detach_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_hydrate_detach_tests.rs),
and
[`tests_live_sync_attach.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/tests_live_sync_attach.rs)
cover listing bindings before uploading a requeued pending row, recovering
detached slots locally or from the grace period, handling refused detaches and
restarts, and auto-enqueuing attachment detach reconciliation after session
removals.
