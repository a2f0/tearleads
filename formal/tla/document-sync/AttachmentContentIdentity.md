# Attachment content identity

[`AttachmentContentIdentity.tla`](./AttachmentContentIdentity.tla) checks that
a valid old blob binding never replaces the attachment bytes selected by the
current authenticated document.

| Model action or predicate | Production seam |
| --- | --- |
| `BeginHydration` / `CheckContentDigest` | [`hydrateDocumentAttachmentBlobs`](../../../packages/client-sdk/src/workflows/blobs/hydration/hydrate.ts) compares [`attachmentContentSha256`](../../../packages/client-sdk/src/data/blobs/attachmentContentIdentity.ts) with the document attachment intent |
| `AdvanceView` | [`addDocumentAttachments`](../../../packages/client-sdk/src/data/documents/documentContent.ts) records the content digest inside encrypted Loro content |
| `PersistView` | `saveDocument` advances the durable document frontier after local content changes |
| `CheckLiveIntent` | [`commitHydratedAttachment`](../../../packages/client-sdk/src/stores/documents/documentStore/attachments/attachmentHydrationCommit.ts) rechecks the current document before the guarded commit |
| `CompareStoredCopy` | [`saveHydratedAttachment`](../../../packages/client-sdk/src/data/persistence/documents/internal/hydratedAttachmentPersistence.ts) compares the durable slot inside a SQLite transaction |
| `CheckStoredIntent` | `saveHydratedAttachment` checks the captured document `snapshotEndVersion` in the same transaction |
| `Cancel` / `RefreshRefusedCopy` / `RefusedCopyReloaded` | [`refreshRefusedAttachmentSlot`](../../../packages/client-sdk/src/stores/documents/documentStore/attachments/attachmentHydrationCommit.ts) reloads the durable winner after a refused compare-and-set |
| `StaleCopyCannotReplaceWinner` | `saveHydratedAttachment` rejects an outdated storage-key comparison even when document intent is unchanged |
| `CommitHydration` | `guardedTransaction` checks the synchronous guard before dispatching commit |
| `OtherFacadeInstalls` | `saveLocalAttachment` can install a competing copy while hydration is in flight |
| `OtherFacadeInstallsSameIntent` | `saveLocalAttachment` can install another copy of the same authenticated content |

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
slots; [SharedCopyReclaim](./SharedCopyReclaim.md) checks their deletion. Different
bindings carrying identical plaintext represent the same content identity.
Missing or mismatching bytes are availability failures: a document update can
arrive before its attachment upload. The model proves safety, not eventual
availability, network ordering, or garbage collection.

The safety claim is about replacement. An empty slot has no held copy to
protect, so `hydrateDocumentAttachmentBlobs` installs a validly signed served
binding whose digest differs from the document intent when the slot holds no
local bytes, recording the served digest on the local record so the store
reports the slot as `intent-mismatch` until the content update carrying that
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
[QueuedDocumentCreate](../local-trust/QueuedDocumentCreate.md): a refused carry
never drops the queued row and never publishes content naming an unbound
attachment.

Pending upload rows persist the staging digest with the bytes and slot metadata.
[`recoverDroppedAttachmentSlots`](../../../packages/client-sdk/src/stores/documents/documentStore/initialization/initializationRecovery.ts)
restores that local intent without reading the byte file, including after the
file becomes unavailable. This is the local input boundary for the model;
runtime crash-recovery tests cover the interrupted write and unavailable-file
cases. Once sync is running, a removed or replaced slot supersedes its pending
upload. Queue settlement checks that intent before upload and after byte
inspection, deleting only the obsolete storage identity under the
live-generation guard. Runtime regressions cover queue progress, a concurrent
replacement, cancellation, and corruption of bytes that still belong to the
current intent. These queue availability cases are outside this model's
hydration safety claim.
