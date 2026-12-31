# Attachment content identity

[`AttachmentContentIdentity.tla`](./AttachmentContentIdentity.tla) checks that
a valid old blob binding never replaces the attachment bytes selected by the
current authenticated document.

| Model action or predicate | Production seam |
| --- | --- |
| `BeginHydration` / `CheckContentDigest` | [`hydrate_document_attachments`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs) and [`persist_hydrated_attachment_slot`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_hydrate_download.rs) compare [`sha256_bytes`](../../../../packages/core/crates/tearleads-core/src/hash.rs) with `DocumentAttachmentSlotIntent` |
| `AdvanceView` | [`add_document_attachments`](../../../../packages/core/crates/tearleads-engine/src/crdt/attachments_rows.rs) and [`apply_edit_to_doc`](../../../../packages/core/crates/tearleads-engine/src/editing/session_ops.rs) record the content digest inside encrypted Loro content |
| `PersistView` | [`save_document_core`](../../../../packages/core/crates/tearleads-runtime/src/documents/commands_documents.rs) and [`persist_session_delta`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) advance the durable document frontier after local content changes |
| `CheckLiveIntent` | [`HydrateAttachmentsStep`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_hydrate.rs) loads live slots with [`list_document_attachments`](../../../../packages/core/crates/tearleads-engine/src/crdt/attachments_rows.rs) before [`persist_hydrated_attachment_slot`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_hydrate_download.rs) commits |
| `CompareStoredCopy` | [`commit_bound_attachment_projection`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) and [`upsert_attachment_blob_projection`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) compare and update the durable slot inside a SQLite savepoint |
| `CheckStoredIntent` | [`persist_session_delta`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) and [`commit_bound_attachment_projection`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) check the durable frontier and content digest in the same savepoint |
| `Cancel` / `RefreshRefusedCopy` / `RefusedCopyReloaded` | [`should_hydrate_slot`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs) and [`rejected_binding_key`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs) refuse mismatching served bindings while [`refresh_session_from_storage`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) reloads durable state |
| `StaleCopyCannotReplaceWinner` | [`commit_bound_attachment_projection`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) rejects an outdated storage-key or upload-identity comparison even when document intent is unchanged |
| `CommitHydration` | [`createSessionBlobStore`](../../../../packages/client-sdk/src/client/session/sessionBlobStore.ts) and [`run_in_savepoint`](../../../../packages/core/crates/tearleads-client/src/repos/mod.rs) enforce the synchronous commit guard and SQLite savepoint atomicity |
| `OtherFacadeInstalls` | [`persist_attachment_projections_in_tx`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) and [`upsert_pending_attachment`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) can install a competing copy while hydration is in flight |
| `OtherFacadeInstallsSameIntent` | [`persist_attachment_projections_in_tx`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) can install another copy of the same authenticated content |

The bounds contain two content identities, three storage copies, one slot, and
a delayed hydration. A refreshed slot cannot authorize a stale document view to
replace newer intent on its next attempt; the durable document frontier is
checked independently of the storage copy and the live in-memory intent.
The runtime captures the durable document frontier before its guarded commit,
after downloading bytes. The model abstracts that version to attachment content
identity; the separate live-intent guard rejects a changed attachment regardless
of when unrelated document edits advanced the frontier.
The model checks both current-view intent and preservation of a newer durable
copy installed by another facade. Each guard has a registered negative control.
It abstracts authenticated document history, signature verification, collision
resistance and encryption. Hydrated copies share one storage key per blob across
slots; [SharedCopyReclaim](../sharing/SharedCopyReclaim.md) checks their
deletion. Different bindings carrying identical plaintext represent the same
content identity.
Missing or mismatching bytes are availability failures: a document update can
arrive before its attachment upload. The model proves safety, not eventual
availability, network ordering, or garbage collection.

The safety claim is about replacement. An empty slot has no held copy to
protect, so `hydrate_document_attachments` installs a validly signed served
binding whose digest differs from the document intent when the slot holds no
local bytes, recording the served digest on the local record so the store
reports the slot as `intent_mismatch` until the content update carrying that
digest arrives. The bind and the content update are two server
writes; an uploader lost between them must not leave the attachment invisible
forever. `CheckContentDigest` still governs every replacement: a held copy is
never overwritten or deleted for a mismatching served binding, and that
binding is remembered per (slot, binding, intent) so it is downloaded once.
The one exception is a held copy that a held-copy check found missing or
damaged (`unavailable`) and whose row already differed from the document
intent. Its bytes are gone and were never the ones the document selected, so
it gives up its storage key and takes the served binding back flagged, as an
empty slot does. An unavailable copy whose row matches the intent keeps its
key, so only bytes matching the intent replace it. The model's held copy is
always readable, so this exception, like the empty slot, is outside its
replacement claim and leaves its states unchanged.
The uploader also pushes the content update in the same sync pass as the bind,
narrowing the window to a crash between two consecutive requests. A new
document's first update, held back for its only attachment, rides in that bind
as `documentSync` and commits after the binding row in the same transaction,
which closes the window for that update. This model's states are unchanged,
since the bind still precedes the content update. The carry and its refusal,
which falls back to a plain bind and then the two writes, are checked in
[QueuedDocumentCreate](../../local-trust/authoring/QueuedDocumentCreate.md): a
refused carry never drops the queued row and never publishes content naming an
unbound attachment.

Pending upload rows persist the staging digest with the bytes and slot metadata.
[`list_pending_attachments`](../../../../packages/core/crates/tearleads-client/src/repos/attachments.rs)
and [`persist_recovered_attachment_slot`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_recover_support.rs)
preserve and restore that local intent without reading the byte file until
upload staging, including after the file becomes unavailable. This is the local
input boundary for the model; runtime crash-recovery tests cover the
interrupted write and unavailable-file cases. Once sync is running, a removed
or replaced slot supersedes its pending upload. Queue settlement checks that
intent before upload and after byte inspection, deleting only the obsolete
storage identity under the live-generation guard. Runtime regressions cover
queue progress, a concurrent replacement, cancellation, and corruption of bytes
that still belong to the current intent. These queue availability cases are
outside this model's hydration safety claim.
