# Content Write Authority

[ContentWriteAuthority.tla](./ContentWriteAuthority.tla) models a writer that
gains access after a child's original parent pin, writes, and is later removed
before the write reaches another device. Advancing the
leaf must not replace the signed write-time path with that original pin.
A current group snapshot must not replace the membership cited by the write.

The bounded configuration has three parent [heads](../../../docs/glossary/sync.md#head),
two leaf heads, one writer, and writes carrying their cited parent, leaf, and
server head at commit. The parent manifests separate grant presence from the
referenced group version; group version 0 contains the writer and version 1
removes it. Parent 1 adds the grant; parent 2 advances the group reference after
removal. TLC explores all grant, write, leaf advancement, removal, and delayed
read interleavings. The reader can initially hold only the pre-grant proof. A
read missing its cited ancestor refreshes the served history before it verifies
the frozen response. Honest fresh projections include all retained cited heads;
a second missing dependency after the one runtime refresh still fails
verification. This applies to submitted document responses and attachment
ciphertext. An attachment hydration or key-rewrap run shares one refresh across
its decryptions.

The document is also linked into a second container. A second reader opens it
only through that link and starts with none of the leaf's history, so it must
be served the leaf path that every write through the leaf cites. The document
may later be unlinked from the leaf, after which the empty leaf may be
deleted; readers on the other link must still verify the writes made through
it. `CitedHeadsReachEveryReader` states that every reader who can open the
document is served every committed write's cited head.

| Model action or predicate | Production seam |
| --- | --- |
| `CommitWrite` | [`verifyWriteHeader`](../../../packages/crypto/src/keying/writeHeader/writeHeader.ts) (the path citation rule of [the core's write header verifier](../../../packages/core/crates/tearleads-core/src/keying/document/header/verify.rs)), [`resolveCurrentContainerManifestRefs`](../../../packages/api/src/workflows/documents/mutations/shared/currentContainerPaths.ts) (its head pin reads the FOR SHARE rows [`lockSyncDocumentWriteFrontier`](../../../packages/api/src/workflows/documents/mutations/syncWriteFrontier.ts) returns, which stay current until commit) |
| `RekeyBeforeFrontierLock` / `parentEpoch` | [`commitSyncDocumentWrites`](../../../packages/api/src/workflows/documents/mutations/syncWriteCommit.ts) runs [`applyContainerRekeys`](../../../packages/api/src/workflows/containers/mutations/index.ts) before [`lockSyncDocumentFrontier`](../../../packages/api/src/workflows/documents/mutations/syncWriteCommit.ts); an attachment bind runs [`applyAttachmentContainerRekeys`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts) before [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts), and its carried `documentSync` may hold no rekeys ([`refineSingleUpdateSeed`](../../../packages/validators/src/request/documentCreateSeed.ts)) |
| `CheckWriteAuthority` / `CommittedWritesAreAuthorized` | [`verifyWriteHeader`](../../../packages/crypto/src/keying/writeHeader/writeHeader.ts) refuses a write the cited path does not authorize, by the committed-target rules of [the core's content write authority](../../../packages/core/crates/tearleads-core/src/keying/document/access/authority.rs) |
| `ReadWrite` | [`documentWriteAuthorizationForHeader`](../../../packages/client-sdk/src/data/documents/shared/sync/syncResponseAuthorization.ts), [`resolveEventContainerPaths`](../../../packages/client-sdk/src/data/keyingProjectionVerification/document/documentDependencyPaths.ts), [`resolveSubmittedDocumentSyncResult`](../../../packages/client-sdk/src/workflows/documents/sync/syncSubmittedResult.ts), [`createAttachmentProofReader`](../../../packages/client-sdk/src/workflows/blobs/verification/attachmentDecryptor.ts) |
| `ReadCurrentMembership` | [`resolveHistoricalContainerPathUserAccessLevel`](../../../packages/crypto/src/keying/containerAccess/containerPathAccess.ts) |
| `HonestWritesRemainReadable` | [`verifyWriteHeader`](../../../packages/crypto/src/keying/writeHeader/writeHeader.ts), [`verifyAttachmentBindingEvent`](../../../packages/crypto/src/keying/documentAccess/attachmentAccessEvent.ts) |
| `NewWritesUseCurrentAuthority` | [`assertCurrentContainerPath`](../../../packages/api/src/workflows/containers/mutations/shared/manifests.ts) |
| `Served` / `ServeEveryWriteDependency` / `CitedHeadsReachEveryReader` | [`loadDocumentWriterProjectionVerificationMaterial`](../../../packages/api/src/workflows/documents/writerProjection.ts) adds every hash [`listDocumentContentWriteDependencyHashes`](../../../packages/api/src/access/shared/internal/contentWriteDependencies.ts) reads from the document's and its attachments' write headers, with no filter by the requester's own links, and loads each path with its predecessors and citations; [`verifyDocumentWriterProjection`](../../../packages/client-sdk/src/data/keyingProjectionVerification/document/documentProjectionVerification.ts) verifies those paths at their referenced membership |
| `Unlink` | [`mutateDocumentLinkSet`](../../../packages/api/src/services/documents/documentMutations.ts) removes the leaf from the document's link set |
| `DeleteLeaf` / `RetainManifestsOnDelete` | [`deleteLeafContainerRow`](../../../packages/api/src/workflows/containers/deleteContainer.ts) refuses a container with a linked user document; `deleteContainer` removes the container row and its metadata document but keeps the container's [`accessManifests`](../../../packages/api-shared/src/schema/accessManifests.ts) rows, which only an organization purge ([`deleteOrganizationRemoteRows`](../../../packages/api/src/workflows/billing/organizationPurgeRows.ts)) deletes |

A write may cite any head, including one that does not authorize the writer,
as a revoked writer can still submit; the API commits only an authorized one
(`CommittedWritesAreAuthorized`).

## Ordering inside the write transaction

A sync request may carry signed `container.rekey` payloads. A rekey gives a
container a new key epoch without changing its grants, and the client cites
the head the rekey produces. The API applies the carried rekeys first, then
takes the frontier lock, and checks the write's citations against the head
rows that lock read. No other transaction can change those rows before commit,
so the check sees the heads current at commit. `CommitWrite` carries at most
one rekey of the parent (`parentEpoch` 0 to 1), and `NewWritesUseCurrentAuthority`
requires both the cited head and the cited epoch to be current at commit. A
rekey from another transaction is serialized by the lock: it lands wholly
before or after the write, as `AdvanceParent` does. An attachment bind locks
its heads before the update it carries runs, so the request validator refuses
a carried update with rekeys of its own; the bind's own rekeys apply before
its lock.

## Negative controls

Eight negative controls read through the original parent pin, authorize
historical writes with current membership, disable the API's current-path
requirement, commit a write its cited path does not authorize, refuse a
response using stale cached evidence without refreshing it, filter the
projection to the reader's own links, delete a container's manifests with it,
or apply the carried rekey after the frontier lock. Each must violate its named
invariant; either the filtered projection or the deleted manifests also makes
the reader on the other link refuse an honest write. The last control,
`content-write-rekey-after-frontier-lock`, checks the citation against the
pre-rekey rows the lock read, then commits the rekey: a write citing the old
epoch commits against the new one and breaks `NewWritesUseCurrentAuthority`.
The registered run explores 2,841 generated and 564 distinct states.
Hashes, signatures, exact sorted citation sets, document/blob target coverage,
and lineage validation are abstracted as verified inputs here; runtime tests
cover their concrete checks.
This model does not prove semantic currency against a dishonest server or
prevent a removed signer and server from supplying a previously valid historical
authorization.
