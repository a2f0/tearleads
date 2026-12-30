# Pending attachment detach

[`PendingAttachmentDetach.tla`](./PendingAttachmentDetach.tla) models a bind
that commits before its response reaches the client or local settlement
finishes. Removing the slot must preserve a detached row and expose it to the
current store's detach pass, as well as after a restart.

| Model action or predicate | Production seam |
| --- | --- |
| `UploadCommitted` | `bindBlobAttachment` may commit a binding before its response arrives |
| `Settle` | [`commit_bound_attachment_projection`](../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) (called by [`persist_bound_attachment`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs)) replaces the pending upload with a held projection row and records `document_recorded_attachment_slots` |
| `Remove` / `KeepPendingMarker` | [`persist_attachment_projections_in_tx`](../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) marks removed projections with `detached_at`, and [`DocumentSessionManager.apply_edit_request`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) records durable slot sightings via `record_attachment_slots` |
| `Remove` / `InstallPendingMarker` | [`auto_enqueue_document_sync`](../../../packages/core/crates/tearleads-runtime/src/documents/commands_documents.rs) inspects [`has_durable_attachment_work`](../../../packages/core/crates/tearleads-runtime/src/documents/commands_documents.rs) (`list_pending_attachments` and `restore_attachment_slots`) and enqueues attachment sync on the active runtime via `WasmSyncRuntime.request_attachment_sync` |
| `Crash` / `Reload` | [`WasmSyncRuntime.enqueue_durable_pending_syncs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) and [`DetachRemovedSlotsStep.start_detach`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) rebuild pending and removed-slot detach state from durable rows (`list_pending_attachments` and `restore_attachment_slots`) |
| `Detach` | [`DetachRemovedSlotsStep.step`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) and [`reconcile_removed_attachment_slots`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/detach.rs) list bindings via `list_document_attachments` and invoke [`post_blob_attachment_detach`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_http.rs) / `sign_blob_attachment_detach_event` for an active binding |
| `Drop` | [`transition_removed_slot_detach`](../../../packages/core/crates/tearleads-client/src/subsystems/documents.rs) settles to `RemovedSlotDetachState.None` (`RemovedSlotSightingWrite.Forget`) after detach or an absent remote binding, and [`persist_detach_sighting_writes`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_attach_detach.rs) removes the durable sighting via `forget_attachment_slots` |
| `Reclaim` | [`is_storage_key_referenced_by_any_attachment`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) retains bytes while a `document_pending_attachments` or `document_attachment_blob_projection` row references them (checked before deletion in [`delete_document_core`](../../../packages/core/crates/tearleads-runtime/src/documents/commands_doc_lifecycle.rs) and in [`delete_unused_files`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/unused_files.rs)) |

The finite model bounds one slot and one copy with a persisted upload identity.
It explores removal both before and after a remote commit, ordinary settlement,
and restarts between steps. It abstracts signatures, shared-copy locking,
network failures as stuttering, and document identity changes; the latter are
covered by the generation and persistence CAS tests. It bounds removal
after a bind attempt has finished or the process has exited;
an outstanding network request committing across removal is outside this model.
The separate SharedCopyReclaim model covers references from other slots.

Liveness assumes eventual successful sync: reload is weakly fair and detach is
strongly fair across repeated crashes. It does not promise progress while
permanently offline. Negative controls independently omit the durable marker and
the open-store map update. The Rust engine and WASM runtime regressions in
[`tests_live_sync_attach.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/tests_live_sync_attach.rs),
[`sync_attachments_security_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_security_tests.rs),
and
[`executor_policy_detach_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_policy_detach_tests.rs)
cover preserving concurrent pending-slot replacements on bind settlement,
persisting and restoring removed-slot detach sightings across restarts,
auto-enqueuing attachment detach sync on session removals, and cleaning up
settled sightings after detach or an absent binding.
