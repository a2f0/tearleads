# Attachment bind document version

[`AttachmentBindDocumentVersion.tla`](./AttachmentBindDocumentVersion.tla)
models an upload into a slot that another device keeps editing. The uploader
checks that the signed document content still asks for its bytes, then binds.
The server cannot read that content, so the bind carries the document version
the check read, and the API refuses it while the document holds a committed
update that version lacks. The bind also carries the uploader's processed
cursor, and the API weighs only updates committed after it, so an update
whose declared span no client can ever hold (an overclaim every reader voids)
stops refusing binds once the uploader has judged it.

| Model action or predicate | Production seam |
| --- | --- |
| `Check` | [`reconcile_seed_doc_after_bind_refusal`](../../../packages/core/crates/tearleads-engine/src/seed/runner/runner_online_attachments_reconcile.rs) and [`prepare_pending_upload_start`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_stage.rs) pull or reconstruct the document, re-check the slot, and return `VerifiedDocumentBindVersion`, or abandon/skip the bind |
| `Check` | `prepare_pending_upload_start` reconstructs via `reconstruct_document_from_storage`, verifies `list_document_attachments`, and encodes `encode_version_vector` in the same step |
| `Bind` | [`verifyAndLockBindSlot`](../../../packages/api/src/workflows/blobs/mutations/bind.ts) verifies the signed bind and keeps the existing binding-generation precondition |
| `Bind` | [`assertAttachmentDocumentVersionCurrent`](../../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts) then runs [`hasDocumentOpsBeyondVersion`](../../../packages/api/src/documents/documentUpdateStore.ts), still under the document head lock [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts) took |
| `Uncovered` | `hasDocumentOpsBeyondVersion` weighs only spans committed after [`readProcessedThroughSequence`](../../../packages/api/src/documents/documentProcessedCursor.ts) resolves the bind's `processedThroughUpdateId` |
| `SentCursor` | [`bind_with_document_version_retries`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload_bind.rs) and [`build_signed_bind_http_request`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_stage.rs) send the cursor [`read_sendable_processed_cursor`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) returns for each version it binds at: one whose recorded version that version covers (`satisfies_version_vector`) |
| `BackgroundPull` | [`record_document_sync_verdicts`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs) advances the cursor when a sync pass's pull completes ([`judge_and_apply_pulled_document_page`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs)) |
| `Overclaim` | [`appendDocumentUpdates`](../../../packages/api/src/workflows/documents/mutations/appendOutgoingUpdates.ts) stores the declared span of an update a reader then voids ([`judge_pulled_updates_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs)) |
| `Bind` (refused) | [`is_attachment_document_changed`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/wire_types.rs) reads `attachment_document_changed` from the bind response in `bind_with_document_version_retries` and [`settle_bind_post_response`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_bind.rs) |
| `Retry` / `RecheckOnRefresh` | `bind_with_document_version_retries` asks for a re-checked `VerifiedDocumentBindVersion` after a refusal, and `UploadPendingAttachmentsStep` re-enters `UploadPhase.StartRound` to re-check via `prepare_pending_upload_start` |
| `Retry` / `PullOnRefusal` | [`UploadPendingAttachmentsStep.step_parts_and_bind`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs) pulls in the same pass through `DocumentSyncStepMachine` ([`UploadPhase.RunDocSyncRetry`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload_retry.rs)) before its re-check |
| `Retry` / `PullOnRefusal` | [`UploadPendingAttachmentsStep.step_next_pending`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs) retries up to `MAX_DOCUMENT_VERSION_REFRESHES` document-sync rounds per upload pass before failing the pass so a later sync signal re-arms |
| `Retry` / `PullOnRefusal` | `bind_with_document_version_retries` ends in one closed [`BindLoopOutcome`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload_bind.rs) (mapped to [`AttachmentUploadOutcome`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs): bound, abandoned, access-state stale, or document-changed exhausted), while other bind failures propagate directly |
| `Remove` / `Restore` / `Replace` / `Unrelated` | `appendDocumentUpdates` commits another device's update under [`lockSyncDocumentWriteFrontier`](../../../packages/api/src/workflows/documents/mutations/syncWriteFrontier.ts) |
| `OtherBind` | `bindBlobAttachment` commits the replacing device's own bytes |

The finite model bounds one slot, one uploader, and `MaxEdits` foreign edits.
A committed document version is the number of edits; the uploader's version
covers a prefix of them. `boundSlot` is a ghost recording what the committed
document asked for when the binding committed.

`FixtureBindingWasRequested` holds whenever an edit commits before the bind:
the bind's check runs under the document head lock that every update write
takes first, so the check and the insert are one step. An edit that commits
after the bind is never refused for it, and can remove the slot. Detaching
that binding is reconciliation by a device that sees both, which
[AttachmentRemovedSlotDetach](./AttachmentRemovedSlotDetach.md) models.
`OtherBytesKept` shows that the uploader never replaces bytes
another device bound into the slot, through the existing
`expectedBindingId` precondition.

`UploadSettles` puts fairness only on the uploader's own pulls and binds,
following the [no-brick](../container-keying/NoBrickedDevice.md) standard: the
other device may stop writing at any point. Because every refusal consumes a
foreign edit committed inside one pull-then-bind window, the uploader binds or
abandons once edits stop. Production bounds the immediate retries: three
re-checks per upload call, each after a pull in the same pass, then three
re-armed store passes in a row, and then it waits for a later sync signal. The
model abstracts that bound as an unbounded series of the uploader's own steps.

The model counts committed updates, while the API compares the span each
update declares. The API stores those spans but cannot check them against the
ciphertext. An honest client declares the span of the ops it encrypted, and a
pull covers it. A dishonest writer can declare a span its payload does not
carry (`Overclaim`): every reader voids that update
([VoidUpdateProgress](../document-sync/VoidUpdateProgress.md)), so no
client's version ever covers it. Without the cursor the API would refuse
every later bind on the document, and `UploadSettles` fails
(`bind-ignores-cursor`). With it, the API skips every update at or before the
cursor the bind carries, because the uploader already imported or voided each
of them.

The cursor is safe to send only with a version that holds every update it
judged. The SDK reads it with the bind's version (`SentCursor`), so a cursor
recorded after the slot check, standing for updates that version lacks, is
not sent; sending it anyway binds a slot a skipped edit removed
(`bind-cursor-ahead-of-version`). An unknown cursor resolves to no cursor,
which only refuses more. The cursor protects the uploader's own race, not the
document: a writer can always bind at a current version, so a cursor it
claims falsely gains it nothing.

An update the Loro runtime fails on is held, not voided, for up to
[`MAX_LORO_RUNTIME_ATTEMPTS`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs)
process lifetimes; the cursor stays before it, so binds behind it are refused
until it settles. That bound, not the cursor, limits how long one crafted update
can stall binds on a document.

The model also abstracts encryption, signatures, staging, lost bind
responses ([PendingAttachmentDetach](./PendingAttachmentDetach.md)), and
concurrent container/document access-state rotations
([AttachmentBindAccessState](./AttachmentBindAccessState.md) covers those). It
treats every foreign update as an edit, because the server compares
whole-document versions, so an unrelated edit refuses the bind as well.

Negative controls drop the server's version check, retry with a newer version
without re-checking the slot, retry at the stale version without pulling,
ignore the cursor, and send a cursor recorded after the slot check. The
first two and the last bind a removed slot, and the other two never settle.
The API regressions in
[`bindDocumentVersion.test.ts`](../../../packages/api/src/services/blobs/bindDocumentVersion.test.ts)
and
[`bindDocumentVersionRace.pg.test.ts`](../../../packages/api/src/services/blobs/bindDocumentVersionRace.pg.test.ts)
cover both interleavings and a bind queued behind an update's head lock, and
[`bindDocumentVersionVoidUpdate.test.ts`](../../../packages/api/src/services/blobs/bindDocumentVersionVoidUpdate.test.ts)
refuses a bind and a detach behind an overclaim without a cursor or with one
the document does not hold, still refuses an honest edit committed after the
cursor, and accepts both once the cursor passes the overclaim. The
[`falseSpanAttachment`](../../../packages/bob-and-alice/src/scenarios/attribution/falseSpanAttachment.test.ts)
scenario has a real reader void a real false-span update and then bind an
attachment to the document. The Rust online seed regressions in
[`tests_online_races.rs`](../../../packages/core/crates/tearleads-engine/src/seed/tests/tests_online_races.rs)
remove or rename the attachment slot while the seeder's bind is in flight (so
the seeder pulls the concurrent edit and abandons the bind cleanly), and land
an unrelated peer edit that refuses the first bind so the seeder pulls past it
and binds without re-staging. The Rust engine attachment upload regressions in
[`sync_attachments_upload_edge_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_edge_tests.rs)
and
[`sync_attachments_upload_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_tests.rs)
cover bounded `attachment_document_changed` retry exhaustion while retaining
the pending row, stage resumption without re-uploading completed parts, and
abandoning the bind cleanly when the re-check returns no version.
