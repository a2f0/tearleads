# Blob Attachment Models

The [model index](../models.md) entries for the models in this directory. Each
entry summarizes what the model checks and links its mapping document, which
names the production seams, bounds, and negative controls.

## Existing Blob Source Authority

[BlobSourceAuthority](./BlobSourceAuthority.md) models existing ciphertext
binding with original-author or source-read authority in addition to
destination-write authority.

## Attachment Bind Access-State Concurrency

[`AttachmentBindAccessState.tla`](./AttachmentBindAccessState.tla) models an
upload racing concurrent container recitations, group policy commits, KEK
rotations, or document link changes between staging and binding: the API
refuses stale container/document heads or KEK targets with
`409 attachment_access_state_stale` while preserving the completed DEK-encrypted
stage, and the uploader evicts its cached projection, re-wraps the same content
key, drops any carried `documentSync`, re-signs, and retries without opening a
second multipart stage ([mapping](./AttachmentBindAccessState.md)).

## Attachment Bind and Detach Document Versions

[`AttachmentBindDocumentVersion.tla`](./AttachmentBindDocumentVersion.tla)
models an upload racing another device's edits to its slot: the API refuses a
bind whose checked document version lacks a committed update, so an edit that
commits first always wins, and the uploader converges by its own pulls once
edits stop ([mapping](./AttachmentBindDocumentVersion.md)).
[`AttachmentRemovedSlotDetach.tla`](./AttachmentRemovedSlotDetach.tla) models a
removal that syncs after the bind, detached at a version holding every
committed op once the bind's own unsent ops are committed
([mapping](./AttachmentRemovedSlotDetach.md)). Both let a writer overclaim a
span every reader voids: the bind or detach carries the client's processed
cursor, the API weighs only updates after it, and each still settles.

## Pending Attachment Detach

[`PendingAttachmentDetach.tla`](./PendingAttachmentDetach.tla) models a bind
that commits before its response reaches the client or local settlement
finishes: removing the slot must preserve a detached row that the current
store's detach pass sees, before and after a restart. See the
[mapping and boundaries](./PendingAttachmentDetach.md).

## Attachment Re-add Reconciliation

[`AttachmentReaddReconcile.tla`](./AttachmentReaddReconcile.tla) models a
removed slot coming back around the detach of its binding: another device
binding its re-add before the content update that records it, a merge recording
the slot again, a staged re-add that rolls back, and a restart. The marker
detaches its own copy's binding, or another blob's once a pull shows the slot
still removed, and settles against committed history before the detach and
again after it lands, so a re-add keeps or regains a binding and its bytes,
other bytes free the slot's first download, and a removal that stands is
cleaned up whichever copy it binds. See the
[mapping and boundaries](./AttachmentReaddReconcile.md).

## Stage Promotion and Server Reclamation

[StagePromotion](./StagePromotion.md) models
[staging](../../../docs/glossary/content.md#blob-stage), promotion, the sweep
and stage cleanup across the database and object store.

## Pending Blob Deletion Visibility

[`PendingBlobDeletionVisibility.tla`](./PendingBlobDeletionVisibility.tla)
models permission-scoped pending-deletion visibility for ordinary organization
members across detach, live-state GC pruning with transient document provenance,
physical object deletion, document and organization purge, legacy pruned rows,
foreign bound roster profiles, authority changes, and tampered read projections.
See the [mapping and negative controls](./PendingBlobDeletionVisibility.md).
