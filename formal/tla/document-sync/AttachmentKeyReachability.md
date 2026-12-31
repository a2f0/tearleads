# Attachment keys across access changes

[`AttachmentKeyReachability.tla`](./AttachmentKeyReachability.tla) models
attachment keys across links, unlinks, and container rotations. A link commits
its signed blob wraps with the document
manifest. A concurrent attachment bind must either precede preparation or
invalidate the prepared binding frontier. Container rotations retain earlier
KEKs; reads can use earlier wraps without requiring another writer to repair
an unrelated document content-key bundle.

| Model action or predicate | Production seam |
| --- | --- |
| `RetainedTargetsNeedCiphertext` / `LinkedDocumentCanUnlink` | [`prepare_blob_rewraps`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) retains existing target envelopes without downloading ciphertext when no new envelope is needed |
| `RemainingEnvelopesRetained` | [`find_retained_blob_target`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) requires an existing envelope at each remaining destination's current KEK epoch |
| `PrepareLink` | [`wrap_missing_blob_targets`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_blobs.rs) and [`wrap_blob_content_key_targets`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/keys.rs) wrap the blob DEK to verified targets |
| `PrepareLinkWithoutListing` | [`prepare_blob_rewraps`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) cites no rewraps without listing when [`list_attachment_blob_projections`](../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) and [`list_pending_attachments`](../../../packages/core/crates/tearleads-client/src/repos/attachments.rs) find no local attachment row; [`mutate_document_link_set`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set.rs) lists afresh and retries after a `document_link_attachments_changed` refusal |
| `cachedWraps` / `cacheValid` | `ApiClient.listDocumentAttachments` caches the envelopes used while preparing link |
| `InvalidateAttachmentCache` | `ApiClient.evictDocumentWriterProjection` also evicts the document attachment list after link/unlink or stale-state retries |
| `MovePreservesCommittedEnvelopes` | [`find_retained_blob_target`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) retains the destination envelope committed by link instead of generating conflicting randomized material |
| `CheckBindingFrontier` | [`lockDocumentLinkBlobRewraps`](../../../packages/api/src/workflows/documents/mutations/linkSetBlobRewraps.ts) checks all active bindings under the exclusive document head |
| `CommitLink` / `UnlinkSource` | [`applyDocumentLinkBlobRewraps`](../../../packages/api/src/workflows/documents/mutations/linkSetBlobRewraps.ts) commits scoped wraps inside the link transaction; it set-loads every blob's preconditions after the blob locks and validates each blob in request order |
| `BindSecond` | [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts) holds the document head through attachment bind |
| `RelinkSource` / `ReuseRetiredWraps` / `ReenteredTargetsRemainWritable` | [`resolveRetainedBlobTargetEnvelopes`](../../../packages/api/src/access/shared/internal/blobs/retainedBlobTargetEnvelopes.ts) reuses a retired target envelope while rejecting changes to active key material |
| `RetainPriorWraps` | [`replaceBlobContentKeyTargetsForExistingBundle`](../../../packages/api/src/access/shared/internal/blobs/blobContentKeyStore.ts) appends target sets |
| `UseHistoricalKeys` | [`verify_attachment_binding_and_write_header`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/verify.rs) and [`unwrap_blob_content_key_from_targets`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/keys.rs) use verified history and retained KEKs |
| `Hydrate` / `IsolateHydration` | [`HydrateAttachmentsStep`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_hydrate.rs) and [`hydrate_document_attachments`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs) verify and commit each slot independently without starving later slots |

A device whose local view holds no attachment row for the document may skip
the listing and cite no rewraps (`PrepareLinkWithoutListing`). Its view can be
stale, so the binding frontier check is what keeps that safe: a commit citing
fewer bindings than are active is refused, and the client lists and prepares
again. Without `CheckBindingFrontier`, that skipped listing commits a link
whose destination cannot open the attachment, violating
`CurrentReadersCanOpen`.

The finite model uses two bindings, two containers, and two KEK epochs. It
abstracts signature verification, ciphertext authentication, and keyring
cryptography. Implementation tests exercise signed link tampering, transaction
rollback, retained SQL rows, a cold destination-only read, and an actual signed
container rekey with a sealed predecessor keyring. The seven negative controls
independently remove frontier validation, wrap retention, historical-key reads,
per-attachment result isolation, ciphertext-independent removal, cache
invalidation between move steps, and reuse when a document returns to an earlier
destination. The route regression covers link, unlink, and relink at an
unchanged KEK epoch, including a conflicting active wrap that must still return
409.
[`moveAttachmentCache.test.ts`](../../../packages/api/src/routes/documents/moveAttachmentCache.test.ts)
additionally exercises a warm
[`ApiClient`](../../../packages/api-client/src/ApiClient.ts) against the real API:
link commits a destination envelope and unlink must retain that exact envelope
on the first attempt. Disabling cache invalidation gives the model the same
pre-link cache on unlink and violates `MovePreservesCommittedEnvelopes`.
Envelope bytes and random generation are abstracted as a conflict when a
retained destination is missing from that cache. Mutation response failures and
late attachment read completions are covered by
[`ApiClient.attachmentInvalidation.test.ts`](../../../packages/api-client/src/tests/blobs/ApiClient.attachmentInvalidation.test.ts);
the model abstracts cache eviction and the next fresh read as one transition.

In addition to safety, a fair unlink action must remain enabled when one blob is
unavailable and no new key envelope is needed. The model does not claim eventual
network delivery or access to withheld ciphertext. The prepared epoch equality
abstracts the API's locked current target validation. Unlink preserves the
historical DEK because blob ciphertext is immutable; it does not make already
obtained bytes secret from a former reader. The model does not abstract
principal membership or authorization policy, which remain separately verified
before wrapping.

Rewrap and hydration verification checks every binding independently before
releasing a key.
[`verify_attachment_binding_and_write_header`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/verify.rs)
and [`unwrap_blob_content_key_from_targets`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/keys.rs)
verify signed binding scope, write headers, and container KEK unwraps across
bindings without trusting conflicting target keys. When a new envelope is
needed, retaining or removing existing envelopes verifies their signed binding
and scope without fetching ciphertext bytes; invalid ciphertext does not block
that removal. Creating a new recipient envelope requires an authenticated
DEK unwrap from verified container KEKs.

The unlink progress property applies while every remaining destination has an
envelope for its current KEK epoch. A concurrent or earlier rekey can invalidate
that precondition; producing the new envelope then requires ciphertext
authentication even though the operation removes a link.
