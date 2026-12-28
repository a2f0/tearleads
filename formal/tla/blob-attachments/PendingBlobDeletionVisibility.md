# Pending blob deletion member visibility

[`PendingBlobDeletionVisibility.tla`](./PendingBlobDeletionVisibility.tla)
models permission-scoped pending-deletion visibility for ordinary organization
members across active binding, detach, live-state GC pruning, physical object
deletion, document purge, organization purge, legacy pruned rows without
provenance, foreign bound roster profiles, membership and grant changes, and
tampered database projections.

| Model action or predicate | Production seam |
| --- | --- |
| `CheckOrgMembership` | [`runListAccessiblePendingBlobDeletionsWorkflow`](../../../packages/api/src/workflows/blobs/accessiblePendingDeletions.ts) calls [`requireDirectOrganizationAccess`](../../../packages/api/src/workflows/organizations/access.ts) before opening the cursor or querying |
| `RequireSignedVerification` / `QueryDocAuthorized` | [`verifyReadableCandidateDocuments`](../../../packages/api/src/workflows/blobs/accessiblePendingDeletions.ts) cryptographically verifies document manifests and container grants via [`verifyStoredDocumentManifest`](../../../packages/api/src/workflows/documents/storedDocumentManifestVerification.ts) and [`resolveReadableContainerAccessBatch`](../../../packages/api/src/workflows/keyingReadAccess.ts) |
| `EnforceForeignRosterAdmin` | [`containerAllowsDocumentRead`](../../../packages/api/src/workflows/blobs/accessiblePendingDeletions.ts) withholds foreign bound roster profile documents returned by [`loadForeignRosterProfileDocumentIds`](../../../packages/api/src/workflows/blobs/accessiblePendingDeletionQueries.ts) unless the caller holds container admin access on Roster Profiles |
| `Prune` / `RecordProvenanceOnPrune` | [`pruneReclaimableBlobs`](../../../packages/api/src/workflows/blobs/gc/reclaimBlobChunk.ts) calls [`recordPrunedBlobProvenance`](../../../packages/api/src/workflows/blobs/gc/reclaimBlobChunk.ts) to insert live detached bindings into [`blobDeletionDocumentProvenance`](../../../packages/api-shared/src/schema/blobAuditObjects.ts) before deleting `attachmentBindings` |
| `RequireProvenanceForPruned` / `QuerySeesBlob` | [`queryCandidatePendingBlobs`](../../../packages/api/src/workflows/blobs/accessiblePendingDeletionQueries.ts) and [`queryCandidateProvenanceDocuments`](../../../packages/api/src/workflows/blobs/accessiblePendingDeletionQueries.ts) require detached `attachmentBindings` for live rows and [`blobDeletionDocumentProvenance`](../../../packages/api-shared/src/schema/blobAuditObjects.ts) for pruned rows, failing closed when provenance is absent |
| `DeleteObject` / `ClearProvenanceOnDelete` | [`recordBlobObjectDeleted`](../../../packages/api/src/workflows/blobs/gc/pendingBlobObjectDeletion.ts) atomically stamps `objectDeletedAt` and deletes the blob's [`blobDeletionDocumentProvenance`](../../../packages/api-shared/src/schema/blobAuditObjects.ts) rows |
| `PurgeDoc` / `ClearProvenanceOnDocPurge` | [`deleteDocumentAttachmentRows`](../../../packages/api/src/workflows/documents/mutations/purgeDocumentRows.ts) deletes both `attachmentBindings` and [`blobDeletionDocumentProvenance`](../../../packages/api-shared/src/schema/blobAuditObjects.ts) for purged documents |
| `OrgPurge` / `ClearProvenanceOnOrgPurge` | [`deleteOrganizationRemoteRows`](../../../packages/api/src/workflows/billing/organizationPurgeRows.ts) deletes every [`blobDeletionDocumentProvenance`](../../../packages/api-shared/src/schema/blobAuditObjects.ts) row in the purged organization |

## Properties

- `OnlyAuthorizedMemberSeesBlob`: an ordinary member sees the blob only while
  holding current verified direct organization membership, the blob is
  dereferenced or pruned with no active bindings, and at least one live
  document holding a detached binding (live phase) or provenance row (pruned
  phase) is currently authorized under signed access rules (including container
  `admin` for foreign bound roster profiles).
- `PrunedProvenanceMatchesLiveDetached`: after live-state GC prunes a blob, any
  live document that held a detached binding at prune time continues to
  authorize visibility while physical object deletion is pending.
- `DeletedBlobHasNoProvenance`: completing physical object deletion leaves no
  provenance rows for the blob.
- `PurgedDocHasNoProvenance`: purging a document or organization leaves no
  provenance rows naming a purged document.
- `ProvenanceOnlyWhilePruned`: transient provenance rows exist only while the
  blob is in the post-pruning `deletion-pending` phase.

## Negative controls

Each control in
[`protocolPendingBlobDeletionVisibilityNegativeControls.ts`](../../../scripts/protocol/protocolPendingBlobDeletionVisibilityNegativeControls.ts)
disables one production guard:

- `CheckOrgMembership = FALSE` violates `OnlyAuthorizedMemberSeesBlob`: a
  departed user with retained container grants still sees pending deletions.
- `RequireSignedVerification = FALSE` violates `OnlyAuthorizedMemberSeesBlob`:
  a tampered unsigned grant projection row exposes an unauthorized blob.
- `EnforceForeignRosterAdmin = FALSE` violates `OnlyAuthorizedMemberSeesBlob`:
  a non-admin member with read access to another member's bound roster profile
  sees its pending blob deletion.
- `RequireProvenanceForPruned = FALSE` violates `OnlyAuthorizedMemberSeesBlob`:
  falling back to organization ownership leaks legacy pruned rows and
  purge-orphaned blobs to ordinary members.
- `RecordProvenanceOnPrune = FALSE` violates
  `PrunedProvenanceMatchesLiveDetached`: live-state pruning drops detached
  bindings without recording provenance, hiding `deletion-pending` blobs from
  authorized members.
- `ClearProvenanceOnDelete = FALSE` violates `DeletedBlobHasNoProvenance`:
  completed physical deletion leaves stale provenance rows behind.
- `ClearProvenanceOnDocPurge = FALSE` violates `PurgedDocHasNoProvenance`:
  purging a document leaves stale provenance rows referencing it.
- `ClearProvenanceOnOrgPurge = FALSE` violates `PurgedDocHasNoProvenance`:
  organization purge leaves stale provenance rows behind.

## Boundary

The model abstracts one blob generation and two documents (`d1` ordinary, `d2`
foreign bound roster profile), exploring 31,056 generated and 3,072 distinct
states, treating each database transaction and
read-only snapshot as atomic. Sealed continuation cursor cryptography
(`pendingDeletionCursor.ts`), SQL pagination across multiple blobs, grace
period timing, and stage-to-blob promotion concurrency (`StagePromotion.tla`)
are outside this model and covered by API unit and integration tests.
