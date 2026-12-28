import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const PENDING_BLOB_DELETION_VISIBILITY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/blob-attachments/PendingBlobDeletionVisibility",
    `
    pending-deletion-skips-org-membership | CheckOrgMembership=FALSE | OnlyAuthorizedMemberSeesBlob | A departed user without current direct organization membership must not see pending blob deletions.
    pending-deletion-trusts-tampered-projection | RequireSignedVerification=FALSE | OnlyAuthorizedMemberSeesBlob | A tampered unsigned container grant projection row must not expose unauthorized pending blob deletions.
    pending-deletion-exposes-foreign-roster-profile | EnforceForeignRosterAdmin=FALSE | OnlyAuthorizedMemberSeesBlob | A non-admin member with read access to another member's bound roster profile must not see its pending blob deletions.
    pending-deletion-pruned-falls-back-to-org | RequireProvenanceForPruned=FALSE | OnlyAuthorizedMemberSeesBlob | Organization attribution alone must not expose legacy or purge-orphaned deletion-pending blobs to ordinary members.
    pending-deletion-prune-drops-provenance | RecordProvenanceOnPrune=FALSE | PrunedProvenanceMatchesLiveDetached | Live-state pruning must record live detached document provenance before deleting bindings so authorized members continue seeing deletion-pending blobs.
    pending-deletion-delete-keeps-provenance | ClearProvenanceOnDelete=FALSE | DeletedBlobHasNoProvenance | Completing physical object deletion must atomically clear post-pruning provenance rows.
    pending-deletion-doc-purge-keeps-provenance | ClearProvenanceOnDocPurge=FALSE | PurgedDocHasNoProvenance | Purging a document must delete its post-pruning provenance rows.
    pending-deletion-org-purge-keeps-provenance | ClearProvenanceOnOrgPurge=FALSE | PurgedDocHasNoProvenance | Purging an organization must delete its post-pruning provenance rows.
    `,
  );
