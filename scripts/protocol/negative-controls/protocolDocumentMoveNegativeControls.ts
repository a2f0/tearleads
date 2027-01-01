import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DOCUMENT_MOVE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/authoring/DocumentMovePlacement",
    `
    move-tombstone-erases-new-intent | ProtectPendingTombstones=FALSE | StablePlacement | A buffered unlink tombstone must not delete the placement owned by a pending move.
    move-settles-without-recovered-epoch | CaptureSettledEpoch=FALSE | StablePlacement | A retry after a lost unlink response must settle the verified remote epoch before dropping the intent.
    move-publishes-mixed-local-read | CheckReadMembership=FALSE | StableView | Old link IDs combined with a current summary must be filtered by current membership.
    move-publishes-intermediate-links | ProtectPending=FALSE | StablePlacement | Intermediate remote links and discovery must preserve the pending local move.
    move-accepts-old-discovery | CheckEpoch=FALSE | StablePlacement | A discovery response captured before settlement must not restore old links afterward.
    move-settles-superseded-intent | CheckRevision=FALSE | StablePlacement | A superseded replay cannot settle a newer move or overwrite its placement.
    move-publishes-old-local-read | CheckReadPlacement=FALSE | StableView | A local read that captured the old placement must not publish after a move.
    listing-tombstone-removes-linked-container | TombstonesRequireSignedEvidence=FALSE | StablePlacement | An unverified listing tombstone must not delete a local link row whose container the signed link set still contains.
    discovery-applies-unsigned-page | CheckPageSignature=FALSE | StablePlacement | A discovery page whose head no signer committed must not replace the local placement.
    listing-tombstone-cites-older-head | CheckTombstoneEvidenceEpoch=FALSE | StablePlacement | A signed head older than the device's own must not remove a link a later move restored.
    `,
  );
