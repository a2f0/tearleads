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
| `ImporterBind` | [`assertAttachmentDocumentVersionCurrent`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) checks the bind's version (and refuses uncommitted counters past the committed frontier of another device's peer via [`extendsPeerOwnedByOthers`](../../../packages/api/src/documents/documentPeerOwners.ts) with a terminal `400`), and [`storeVerifiedAttachmentBindingInTransaction`](../../../packages/api/src/access/shared/internal/attachmentBindingStore.ts) stores it with the binding as `bindDocumentVersion` |
| `ImporterBind` naming `Overclaim` ops | [`parseAttachmentDocumentVersion`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) accepts any version vector, so a bind version may name ops of an update the detaching client voided |
| `Observe` | [`record_attachment_slots`](../../../packages/core/crates/tearleads-client/src/repos/document_runtime.rs) records each parsed slot during pulled page application ([`judge_and_apply_pulled_document_page`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs)), bound upload settlement ([`persist_bound_attachment`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs)), and live slot removal ([`DocumentSessionManager.apply_edit_request`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs)) |
| `Observe` | `record_attachment_slots` keeps each seen slot in `document_recorded_attachment_slots` while the record stays bound to the document (updated via [`persist_detach_sighting_writes`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_attach_detach.rs)), and [`restore_attachment_slots`](../../../packages/core/crates/tearleads-client/src/repos/document_runtime.rs) restores them in [`DetachRemovedSlotsStep.start_detach`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs), so a device that restarts between seeing the slot and reading it removed still detaches |
| `ObserveSynced` | `DetachRemovedSlotsStep.start_detach` reconstructs persisted history via [`reconstruct_document_from_storage`](../../../packages/core/crates/tearleads-engine/src/sync/documents/tail_settlement.rs) rather than unstaged session edits ([`DocumentSession.has_pending_local_writes`](../../../packages/core/crates/tearleads-engine/src/editing/session.rs) checks `DocumentSession.pending_base_version` and queued updates) and encodes `encode_version_vector` before listing bindings |
| `ObserveSynced` | [`list_recorded_attachment_slot_ids`](../../../packages/core/crates/tearleads-engine/src/crdt/attachments_rows.rs) reads the document's `content` map keys, so an entry this client cannot parse still counts as recorded |
| `ObserveSynced` | `DetachRemovedSlotsStep.start_detach` drops every remembered slot that [`read_document`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach_document.rs) still finds recorded, and every settled one, then turns the other slots of `restore_attachment_slots` that are not recorded into `RemovedSlotDetachState.Seen` entries, and [`list_document_attachments`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_http.rs) / `parse_document_attachments_list` lists their bindings |
| `Detach` | [`reconcile_removed_attachment_slots`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/detach.rs) and [`DetachRemovedSlotsStep.sign_and_build_detach`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) send `sign_blob_attachment_detach_event` / [`post_blob_attachment_detach`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_http.rs) with the document's version |
| `Detach` | `DetachRemovedSlotsStep.still_removed` reads the document again just before each detach goes out, also after a refreshed access state; a slot recorded again is dropped, and the version sent comes from the same read |
| `Detach` | `assertAttachmentDocumentVersionCurrent` runs [`hasDocumentOpsBeyondVersion`](../../../packages/api/src/documents/documentUpdateStore.ts) under the document head lock [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts) took |
| `SentCursor` | [`read_sendable_processed_cursor`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) gives the detach the processed cursor whose recorded version the view's version covers, and [`readProcessedThroughSequence`](../../../packages/api/src/documents/documentProcessedCursor.ts) resolves it for `hasDocumentOpsBeyondVersion` |
| `Overclaim` / `Held` | [`appendDocumentUpdates`](../../../packages/api/src/workflows/documents/mutations/appendOutgoingUpdates.ts) stores the declared span of an update every reader voids ([`judge_pulled_updates_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs)), so no client version holds its ops |
| `PeerOwnership` bars `ForgeFrontier` | [`claimDocumentPeers`](../../../packages/api/src/documents/documentPeerOwners.ts) runs in `appendDocumentUpdates` under the document head lock and refuses a span past a peer's committed frontier ([`readCommittedDocumentPeers`](../../../packages/api/src/documents/documentPeerOwners.ts)) when another device owns the peer ([`judge_document_peer_spans`](../../../packages/core/crates/tearleads-core/src/keying/document/peer_spans.rs) via [`judgeDocumentPeerSpans`](../../../packages/crypto/src/keying/documentAccess/documentPeerSpans.ts)); [`derive_record_peer_id`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_pull.rs) keeps each record's writer peer secret until its first commit claims it |
| `Detach` | [`assertBindVersionCommitted`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) runs [`hasDocumentOpsBeyondCommittedFrontier`](../../../packages/api/src/documents/documentUpdateStore.ts) against the binding's stored version under the same lock |
| `Detach` (refused) | [`is_attachment_document_changed`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_types.rs) reads the refusal, and [`transition_removed_slot_detach`](../../../packages/core/crates/tearleads-client/src/subsystems/documents.rs) records `RemovedSlotDetachState.Refused` on `RemovedSlotDetachEvent.DetachRefused` so the slot waits for a newer view before sending that binding's detach again |
| `Detach` (refused) | [`DetachRemovedSlotsStep.drive_slots`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach.rs) and `reconcile_removed_attachment_slots` skip a slot in `RemovedSlotDetachState.Refused` at the same binding and version without holding up the remaining slots (`DetachReconcileReport.document_changed_slot_ids`) |
| `Detach` | [`DocumentSession.can_write`](../../../packages/core/crates/tearleads-engine/src/editing/session.rs) / [`can_write_effective_access_level`](../../../packages/core/crates/tearleads-engine/src/editing/session_types.rs) gates local edits and removals, and `AttachmentSyncStepMachine` only detaches with a verified writer projection (`build_attachment_access_material`): a reader leaves the binding to a writer |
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
the detaching client voided. The Rust engine and WASM runtime regressions in
[`sync_attachments_hydrate_detach_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_hydrate_detach_tests.rs),
[`executor_policy_detach_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_policy_detach_tests.rs),
[`step_machine_detach_policy_security_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/step_machine_detach_policy_security_tests.rs),
[`step_attach_detach_live_slot_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach_live_slot_tests.rs),
[`step_attach_detach_answer_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_detach_answer_tests.rs),
[`crdt_interop_tests.rs`](../../../packages/core/crates/tearleads-engine/src/crdt/crdt_interop_tests.rs),
and
[`tests_live_sync_attach.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/tests_live_sync_attach.rs)
detach removed-slot bindings at the persisted document version, persist and
restore slot sightings across restarts, wait without reposting after a
document-changed refusal while continuing with other slots, drop a remembered
removal once the slot is recorded again, keep recorded slot
keys visible via `list_recorded_attachment_slot_ids`, and auto-enqueue detach
reconciliation after session removals. The Rust online seed regression in
[`tests_online_races.rs`](../../../packages/core/crates/tearleads-engine/src/seed/tests/tests_online_races.rs)
verifies that an offline or in-flight slot removal leaves zero bindings and
cleans up any pending upload stage.
