# Attachment removed-slot detach

[`AttachmentRemovedSlotDetach.tla`](./AttachmentRemovedSlotDetach.tla)
models a slot removed on one device before an importer's bind of it commits,
with the removal pushed after the bind. The bind is valid when it commits, so
[AttachmentBindDocumentVersion](./AttachmentBindDocumentVersion.md) does not
refuse it, and the remover never held the bytes, so it has no removal marker
([AttachmentReaddReconcile](./AttachmentReaddReconcile.md)). Any device that
saw the slot recorded and later reads it removed detaches the binding the
server still lists. The API accepts that detach only at a version that holds
every committed op, and only once every op of the version the binding was
bound at is committed.

| Model action or predicate | Production seam |
| --- | --- |
| `ImporterBind` | [`assertAttachmentDocumentVersionCurrent`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) checks the bind's version (and refuses uncommitted counters past the committed frontier of another user's peer via [`extendsPeerOwnedByOthers`](../../../packages/api/src/documents/documentPeerOwners.ts) with a terminal `400`), and [`storeVerifiedAttachmentBindingInTransaction`](../../../packages/api/src/access/shared/internal/attachmentBindingStore.ts) stores it with the binding as `bindDocumentVersion` |
| `ImporterBind` naming `Overclaim` ops | [`parseAttachmentDocumentVersion`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) accepts any version vector, so a bind version may name ops of an update the detaching client voided |
| `Observe` | [`observeRecordedAttachmentSlots`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/removedSlotDetaches.ts) records each slot a published snapshot holds, so only a slot this client parsed can count as removed |
| `Observe` | [`RecordedAttachmentSlotRepository`](../../../packages/client-sdk/src/data/persistence/documents/records/recordedAttachmentSlotRepository.ts) keeps each seen slot in the local database while the record stays bound to the document, and [`listRemovedAttachmentSlots`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/removedSlotDetaches.ts) restores them first, so a device that restarts between seeing the slot and reading it removed still detaches |
| `ObserveSynced` | [`captureSyncedDocumentView`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncedDocumentView.ts) reads the live document only while `pendingBaseVersion` covers it and no local write is queued, before the pass lists pending updates; [`canSyncDetachedAttachmentBindings`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/index.ts) then requires none |
| `ObserveSynced` | [`listRecordedAttachmentSlotIds`](../../../packages/client-sdk/src/data/documents/documentContent.ts) reads the view's slots from the content map's keys, so an entry this client cannot parse still counts as recorded |
| `ObserveSynced` | `listRemovedAttachmentSlots` names the seen slots the view lacks that the store neither holds nor uploads, and `listDocumentAttachments` lists their bindings |
| `Detach` | [`detachRemovedSlotBindings`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/detachRemovedSlotBindings.ts) sends [`detachAttachmentBinding`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/detachAttachmentBinding.ts) with the view's version |
| `Detach` | `assertAttachmentDocumentVersionCurrent` runs [`hasDocumentOpsBeyondVersion`](../../../packages/api/src/documents/documentUpdateStore.ts) under the document head lock [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts) took |
| `SentCursor` | [`readProcessedCursorForVersion`](../../../packages/client-sdk/src/workflows/documents/sync/processedCursor.ts) gives the detach the processed cursor whose recorded version the view's version covers, and [`readProcessedThroughSequence`](../../../packages/api/src/documents/documentProcessedCursor.ts) resolves it for `hasDocumentOpsBeyondVersion` |
| `Overclaim` / `Held` | [`appendDocumentUpdates`](../../../packages/api/src/workflows/documents/mutations/appendOutgoingUpdates.ts) stores the declared span of an update every reader voids ([`validateDocumentSyncUpdateImports`](../../../packages/client-sdk/src/data/documents/shared/sync/documentSyncImportVerdicts.ts)), so no client version holds its ops |
| `PeerOwnership` bars `ForgeFrontier` | [`claimDocumentPeers`](../../../packages/api/src/documents/documentPeerOwners.ts) runs in `appendDocumentUpdates` under the document head lock and refuses a span past a peer's committed frontier ([`readCommittedDocumentPeers`](../../../packages/api/src/documents/documentPeerOwners.ts)) when another user owns the peer ([`judgeDocumentPeerSpans`](../../../packages/validators/src/documentPeerSpans.ts)); [`recordPeerSeed`](../../../packages/client-sdk/src/data/sync/crdtPeerSeed.ts) keeps each record's writer peer secret until its first commit claims it |
| `Detach` | [`assertBindVersionCommitted`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) runs [`hasDocumentOpsBeyondCommittedFrontier`](../../../packages/api/src/documents/documentUpdateStore.ts) against the binding's stored version under the same lock |
| `Detach` (refused) | [`isAttachmentDocumentChanged`](../../../packages/client-sdk/src/data/blobs/attachments/responses.ts) reads the refusal, and [`planRemovedSlotDetach`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/removedSlotDetachMachine.ts) waits for a newer view before sending that binding's detach again |
| `Detach` (refused) | [`isRemovedSlotDetachWaiting`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/removedSlotDetachMachine.ts) keeps a waiting slot out of `listRemovedAttachmentSlots`, so a pass with no marker lists bindings again only once the view moves; a refused marker detach ([`AttachmentDetachOutcome`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/detachAttachmentBinding.ts)) waits without holding up the markers after it |
| `Detach` | only a store that [`canWriteDocument`](../../../packages/client-sdk/src/stores/documents/documentStore/state.ts) lists removed slots: a reader leaves the binding to a writer |
| `Push` / `Restore` | `appendDocumentUpdates` commits each device's update under [`lockSyncDocumentWriteFrontier`](../../../packages/api/src/workflows/documents/mutations/syncWriteFrontier.ts) |
| `RestoreBind` | `bindBlobAttachment` commits the restoring device's own bytes before its content update |

The finite model treats a document version as a set of ops and the slot as
whatever the newest of a removal and two restores says. `ObserveSynced` reads
exactly the committed document, as a store pass does once nothing it made is
unsent. `ObserveUnsynced` is the remover reading its own unsent removal.
`detachedNamed` is a ghost recording a detach that committed while the
committed document still asked for the slot.

`DetachOnlyRemovedSlot` holds because the detach checks run under the
document head lock that every update write takes first. A detach whose
version lacks a committed op is refused, so a committed restore keeps the
binding it adopted. `RestoreKeepsBinding` holds because a restore with other
bytes binds at a version holding its own unsent re-add, and a detach waits
until every op of that version is committed. Once the re-add commits after
the detaching device's cursor, the version check refuses a view without it;
a view with it shows the slot recorded again, so no detach is sent. The API
now enforces what the removal marker's replaced-binding sighting
([AttachmentReaddReconcile](./AttachmentReaddReconcile.md)) waits for on the
client.

A dishonest writer may commit an update whose declared span names ops no
client holds (`Overclaim`). Every reader voids it, so no view ever covers it,
and a detach checked against every committed op would be refused forever.
The detach therefore carries the observer's processed cursor, recorded with
the view it read, and the API weighs only ops committed after it: the
observer imported or voided everything up to there. A cursor recorded after
the view would skip a restore the view lacks, so the client sends only the
cursor whose recorded version the view's version covers.

A bind version may name such ops too (`ImporterBind` with `named` set): a
dishonest uploader can send any committed counter, and an uploader may hold
an update the detaching device voided. A detach whose own version had to
cover the bind version, the rule the API used before, would then be refused
forever (`CoverBindVersion`). The API asks only that every op of the bind
version be committed, which an overclaim's ops are, and leaves what the
detaching device read to the version check and its cursor.

That reading of the committed frontier needs peer ownership
(`PeerOwnership`). The frontier counts every declared span, so without it a
dishonest writer could overclaim a span on the restorer's peer
(`ForgeFrontier`), putting the unsent re-add inside the frontier and letting a
detach land before the re-add commits. The API refuses another user's span
past the frontier of a peer its writer owns, and a peer stays secret until
its first commit claims it, so only the restorer moves its own peer's
frontier.

Peer ownership does not stop the restorer itself, and the model's restorer is
honest. A dishonest restorer could overclaim its own peer past its unsent
re-add, let readers void that update and a detach land, and then commit the
re-add at the same counters, which the API accepts as a re-assertion. The
slot would then name bytes with no binding. That gives the restorer nothing
it lacks: the API cannot read content, so any writer can record a slot that
names bytes it never bound, or remove a slot, let its detach land, and record
it again. A restore that adopts the active binding (`rs`) was open to the
same steps under the earlier rule, which weighed only the bind version.

`RemovedSlotEventuallyUnbound` puts fairness only on the observing device's
own reads and detaches, following the
[no-brick](../container-keying/NoBrickedDevice.md) standard: the importer,
the remover, and a restoring device may stop at any point. It is
conditional on the importer's bind version being committed. An importer that
bound with an op it never pushes, or with a counter it made up past the
committed document (on an unowned or own peer; counters past another user's
peer frontier are refused at bind time with `400`), leaves a binding no device
can detach; that binding is harmless, and its bytes stay reachable only
through it. Production also asks for one pull after a refusal and then waits
for a newer view, so a binding the API keeps refusing costs one request per
document version.

The model abstracts encryption, signatures, listing pages, and lost
responses. It leaves out the window
[AttachmentReaddReconcile](./AttachmentReaddReconcile.md) already names: a
content update that records the slot again with the same bytes and no bind of
its own, such as a merge or a restore of earlier content, committed after a
detach landed. Neither the server nor the detaching device can see it coming.
A device still holding the bytes under an open removal marker binds them
again once its listing shows the binding gone (the marker's `rebinding`
settle); otherwise the slot has no binding until a device that holds the
bytes binds them. Before this change every device that held the bytes
detached as soon as it read the removal, so the window is not new. What is
new is that a device that never held them detaches too, as #3134 asks: where
no device held the bytes, the binding used to stay, and with it the bytes
such a late re-record could still reach. The observation survives a restart
or a store reload: a device that restarts between seeing the slot and reading
it removed still detaches. A refusal's wait lives only in memory, so after a
restart the device sends that detach once more at the version it then reads,
and the API refuses it again while the reason holds. The model has no restart
action, since a restart keeps what the device saw.

Negative controls drop each API check and the client's synced-view rule,
stop devices that never held the bytes from detaching, ignore the cursor,
and send a cursor recorded after the view. Without the version check a
detach lands after a committed restore; without the bind-version wait it
removes a restore bound ahead of its content; detaching from a view holding
the remover's unsent removal unbinds a slot the committed document still
asks for; without the new path, or without the cursor once a writer
overclaims, the binding is never removed; a detach that must cover the bind
version never removes a binding whose bind version names a voided op;
without peer ownership an overclaim on the restorer's peer removes a restore
bound ahead of its content; and a cursor ahead of the view skips a committed
restore. The
API regressions in
[`detachDocumentVersion.test.ts`](../../../packages/api/src/services/blobs/detachDocumentVersion.test.ts)
refuse a detach behind a committed edit and one while the binding's bind
version holds an unsent op, and accept one whose bind version names an op
the detaching client voided. The store regressions in
[`removedSlotDetach.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/removedSlotDetach.test.ts)
detach a never-held slot's binding at the view's version, leave a slot the
client never parsed, wait after a refusal without listing again, and let a
held copy's waiting marker pass to the next;
[`syncedDocumentView.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncedDocumentView.test.ts)
refuses to cite a document holding an edit not yet enqueued and keeps an
unparsed entry recorded. The Rust online seed regression in
[`tests_online_races.rs`](../../../packages/core/crates/tearleads-engine/src/seed/tests_online_races.rs)
verifies that an offline or in-flight slot removal leaves zero bindings and
cleans up any pending upload stage.
