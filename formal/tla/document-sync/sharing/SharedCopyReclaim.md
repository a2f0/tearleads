# Shared copy reclaim

[`SharedCopyReclaim.tla`](./SharedCopyReclaim.tla) models reclaiming a
hydrated attachment copy. Hydration stores a blob's bytes under one storage key
for every slot that holds the blob, so one local copy can back slots in several
documents. Deleting one slot's row must not delete bytes another slot still
holds: hydration skips a slot that already names a copy, so those bytes would
never be downloaded again.

| Model action or predicate | Production seam |
| --- | --- |
| `Hydrate` | [`hydrate_document_attachments`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs) and [`persist_hydrated_attachment_slot`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_hydrate_download.rs) write the copy and commit the slot row through [`store_downloaded_file`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/local_files.rs) |
| `Drop` / `CheckReferences` / `FinishReclaim` (replaced copy) | When a download replaces a slot's copy, `store_downloaded_file` commits the new row and then calls [`delete_unnamed_local_file`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/local_files.rs), which checks held and pending rows and deletes the old copy in the same engine step, so no hydration or upload runs in between |
| `Drop` | [`delete_synced_document_records`](../../../../packages/core/crates/tearleads-client/src/repos/unused_files.rs) removes a document's attachment rows and queues its downloaded copies in one savepoint. [`delete_document_core`](../../../../packages/core/crates/tearleads-runtime/src/documents/commands_doc_lifecycle.rs) deletes the copies itself after [`is_storage_key_referenced_by_any_attachment`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs) |
| `ResetToPending` | [`clear_remote_sync_state`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs) atomically clears remote identities and moves held copies to pending uploads with the same storage key via [`queue_republish_work`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_plans.rs) |
| `ReloadIdentity` | [`refresh_session_from_storage`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) adopts the reset local-only document record while preserving live session state |
| `RemoveLocalSlot` / `QueueLocalRemoval` | [`persist_attachment_projections_in_tx`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) detaches removed projections and deletes pending uploads in the document savepoint without deleting shared bytes. The engine [does not queue](#what-the-engine-keeps) the copy here |
| `ColdReload` | [`list_attachment_blob_projections`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) reads held rows only, so a reset slot's copy is known through [`list_pending_attachments`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) |
| `ColdRemove` / `ResolvePendingRemoval` | [`persist_attachment_projections_in_tx`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) deletes any pending upload for a slot absent from Loro even when no held projection row is mapped |
| `Restart` / `RemovalIsDurable` | [`list_pending_attachments`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) and [`delete_pending_attachment`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) keep durable upload state aligned with live Loro slots across restarts |
| `DropPending` / `QueueDroppedPending` | [`clear_derived_remote_tables`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_clear.rs) and [`give_up_pending_attachment`](../../../../packages/core/crates/tearleads-client/src/repos/attachments_given_up.rs) drop pending uploads. The engine [does not queue](#what-the-engine-keeps) the copies here |
| `UnheldCopyQueued` | `delete_synced_document_records` queues a downloaded copy with its last reference, via [`queue_orphan_blob_reclaims`](../../../../packages/core/crates/tearleads-client/src/repos/unused_files.rs). Elsewhere the engine [keeps the copy](#what-the-engine-keeps) |
| `BeginReclaim` / `CheckReferences` | [`delete_unused_files`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/unused_files.rs) goes through [`list_orphan_blob_reclaims`](../../../../packages/core/crates/tearleads-client/src/repos/unused_files.rs). For each key [`delete_unnamed_local_file`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/local_files.rs) checks `document_pending_attachments` and `document_attachment_blob_projection`, and a copy that some row still holds is only acknowledged ([`acknowledge_orphan_blob_reclaim`](../../../../packages/core/crates/tearleads-client/src/repos/unused_files.rs)) |
| `FinishReclaim` / `LockReclaim` | `delete_unnamed_local_file` checks and deletes in one engine step, and [`delete_unused_files_if_due`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_unused_files.rs) runs only while no request is in flight, so no hydration comes in between. [`createSessionBlobStore`](../../../../packages/client-sdk/src/client/session/sessionBlobStore.ts) serializes per-key host blob mutations through `deleteBytes` and [`delete_blob`](../../../../packages/core/crates/tearleads-engine/src/blobs/mod.rs) |
| `HeldCopyPresent` | [`should_hydrate_slot`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs) and [`HydrateAttachmentsStep`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_hydrate.rs) skip a slot whose local projection already names its held copy |

## What the engine keeps

The model queues the copy with every last reference. The engine does so only for
a copy that was downloaded for a document which sync deletes. A copy that was
replaced, removed, given up or dropped by a reset stays without being queued,
because the history of its document can restore it
([limits](../../../../docs/sync/orphan-and-container-recovery.md#attachment-files-that-nothing-uses)).
`UnheldCopyQueued` and `UnheldCopyReclaimed` therefore do not hold for those
copies. `HeldCopyPresent` does: `QueueDroppedPending = FALSE` breaks only
`UnheldCopyQueued`.

## Bounds and checks

The bounds are two slots in one organization and one shared copy, with durable
held/pending references and the open stores' identity/copy views. Reset converts
the organization's references atomically; individual stores can adopt their new
identity later. A store opened after reset sees a reset slot only through its
pending upload; removing that slot, or dropping an unavailable upload, must still
queue the copy. Four negative controls fail
`HeldCopyPresent`:

- deleting with a direct `deleteBytes`, without the reference check;
- a reclaim whose check and delete are not serialized with hydration, so a slot
  re-hydrated in between loses its bytes;
- direct byte deletion after removing a local-only slot whose shared copy
  became a pending upload during reset;
- a reclaim that checks held rows but ignores pending upload references.

Two more fail the reset lifecycle: a cold-store removal that cannot resolve a
pending-only slot's key violates `RemovalIsDurable` when startup recovery
restores it, and dropping a pending upload without queueing violates
`UnheldCopyQueued`.

[`sync_remote_reset_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_remote_reset_tests.rs)
and [`unused_files_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/unused_files_tests.rs)
exercise organization reset, pending-attachment preservation, the queue, and
reference checks against SQLite. They verify that reset moves active attachment
references into pending uploads without dropping shared bytes, that it queues
nothing, and that shared copies stay while any projection or pending upload still
references them. These are runtime regressions, not an automated implementation-to-model
trace projection.

`UnheldCopyReclaimed` checks that a copy nobody holds is eventually deleted,
under weak fairness of the reclaim steps. The model abstracts the byte
content, which is identical for every slot because the key names the blob, and
the reclaim's retry schedule. Slot removal and queueing are atomic inside the
SQLite savepoint. Failed byte deletion and retry scheduling are covered by
runtime reclaim tests.
