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
| `RetainedTargetsNeedCiphertext` / `LinkedDocumentCanUnlink` | [`prepareDocumentLinkBlobRewraps`](../../../packages/client-sdk/src/workflows/documents/linkSet/linkSetBlobRewraps.ts) verifies retained binding scope without downloading ciphertext when no new envelope is needed |
| `RemainingEnvelopesRetained` | [`retainedTarget`](../../../packages/client-sdk/src/workflows/documents/linkSet/linkSetBlobRewraps.ts) requires an existing envelope at each remaining destination's current KEK epoch |
| `PrepareLink` | `prepareDocumentLinkBlobRewraps` authenticates bytes and wraps their DEK to verified targets |
| `PrepareLinkWithoutListing` | [`speculativeBlobRewraps`](../../../packages/client-sdk/src/workflows/documents/linkSet/linkSetRemote.ts) cites no rewraps without listing when [`documentMayHaveAttachments`](../../../packages/client-sdk/src/data/persistence/documents/documentAttachmentPresence.ts) finds no local attachment row; [`relinkRemoteDocument`](../../../packages/client-sdk/src/workflows/documents/linkSet/linkSetRemote.ts) lists afresh and retries once after a `document_link_attachments_changed` refusal |
| `cachedWraps` / `cacheValid` | `ApiClient.listDocumentAttachments` caches the envelopes used while preparing link |
| `InvalidateAttachmentCache` | `ApiClient.evictDocumentWriterProjection` also evicts the document attachment list after link/unlink or stale-state retries |
| `MovePreservesCommittedEnvelopes` | `prepareDocumentLinkBlobRewraps` retains the destination envelope committed by link instead of generating conflicting randomized material |
| `CheckBindingFrontier` | [`lockDocumentLinkBlobRewraps`](../../../packages/api/src/workflows/documents/mutations/linkSetBlobRewraps.ts) checks all active bindings under the exclusive document head |
| `CommitLink` / `UnlinkSource` | [`applyDocumentLinkBlobRewraps`](../../../packages/api/src/workflows/documents/mutations/linkSetBlobRewraps.ts) commits scoped wraps inside the link transaction; it set-loads every blob's preconditions after the blob locks and validates each blob in request order |
| `BindSecond` | [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts) holds the document head through attachment bind |
| `RelinkSource` / `ReuseRetiredWraps` / `ReenteredTargetsRemainWritable` | [`resolveRetainedBlobTargetEnvelopes`](../../../packages/api/src/access/shared/internal/retainedBlobTargetEnvelopes.ts) reuses a retired target envelope while rejecting changes to active key material |
| `RetainPriorWraps` | [`replaceBlobContentKeyTargetsForExistingBundle`](../../../packages/api/src/access/shared/internal/blobContentKeyStore.ts) appends target sets |
| `UseHistoricalKeys` | [`assertBlobWrapScopeVerified`](../../../packages/client-sdk/src/workflows/blobs/verification/verifiedWrapScope.ts) and [`unwrapBlobContentKey`](../../../packages/client-sdk/src/data/blobs/attachments/projection.ts) use verified history and retained KEKs |
| `Hydrate` / `IsolateHydration` | [`collectHydrationResults`](../../../packages/client-sdk/src/workflows/blobs/hydration/hydrationResults.ts) keeps independent successes and reports typed failures |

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
[`ApiClient.attachmentInvalidation.test.ts`](../../../packages/api-client/src/ApiClient.attachmentInvalidation.test.ts);
the model abstracts cache eviction and the next fresh read as one transition.

In addition to safety, a fair unlink action must remain enabled when one blob is
unavailable and no new key envelope is needed. The model does not claim eventual
network delivery or access to withheld ciphertext. The prepared epoch equality
abstracts the API's locked current target validation. Unlink preserves the
historical DEK because blob ciphertext is immutable; it does not make already
obtained bytes secret from a former reader. The model does not abstract
principal membership or authorization policy, which remain separately verified
before wrapping.

Rewrap authentication streams ciphertext in bounded chunks and discards
plaintext after each authentication check.
[`createAttachmentKeyAuthenticator`](../../../packages/client-sdk/src/workflows/blobs/verification/attachmentKeyAuthenticator.ts)
retains only verified keys, metadata, and the signed ciphertext identity across
bindings. It checks every binding independently and verifies the complete
ciphertext hash before releasing a key for rewrapping. When a new envelope is
needed, transport bandwidth is still required for a cold blob because the signed
header commits the complete ciphertext. Retaining or removing existing envelopes
verifies their signed binding and scope without fetching the bytes; invalid
ciphertext does not block that removal. Creating a new recipient envelope still
requires authenticated bytes.

The unlink progress property applies while every remaining destination has an
envelope for its current KEK epoch. A concurrent or earlier rekey can invalidate
that precondition; producing the new envelope then requires ciphertext
authentication even though the operation removes a link.
