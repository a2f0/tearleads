import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/blob-attachments/AttachmentBindAccessState.tla";
const CONFIG = "formal/tla/blob-attachments/AttachmentBindAccessState.cfg";

export const ATTACHMENT_ACCESS_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "bind-access-skips-epoch-check",
    module: MODULE,
    config: CONFIG,
    constants: { ServerChecksAccessEpoch: "FALSE" },
    expect: { kind: "invariant", name: "BoundTargetsMatchCommittedEpoch" },
    why: "A bind wrapped to stale container KEK targets or manifest heads must not commit after a concurrent access-state rotation.",
  },
  {
    id: "bind-access-skips-writer-auth",
    module: MODULE,
    config: CONFIG,
    constants: { ServerChecksWriterAuth: "FALSE" },
    expect: { kind: "invariant", name: "BoundOnlyWhileAuthorized" },
    why: "A writer revoked after staging must not commit a binding.",
  },
  {
    id: "bind-access-consumes-stage-on-refusal",
    module: MODULE,
    config: CONFIG,
    constants: { KeepStageOnRefusal: "FALSE" },
    expect: { kind: "invariant", name: "PromotedStageMatchesBound" },
    why: "A bind refused for stale access state must roll back without consuming the completed stage.",
  },
  {
    id: "bind-access-does-not-replan",
    module: MODULE,
    config: CONFIG,
    constants: { ClientReplansOnStale: "FALSE" },
    expect: { kind: "liveness", name: "AuthorizedUnexpiredUploadBinds" },
    why: "An authorized uploader must replan on 409 attachment_access_state_stale instead of failing when container heads rotate mid-upload.",
  },
  {
    id: "bind-access-reopens-stage-on-replan",
    module: MODULE,
    config: CONFIG,
    constants: { ClientReusesStage: "FALSE" },
    expect: { kind: "invariant", name: "StageReusedWithoutReupload" },
    why: "Replanning after a stale-access refusal must reuse the completed DEK-encrypted stage rather than opening a second multipart stage.",
  },
  {
    id: "bind-access-keeps-stale-carried-sync",
    module: MODULE,
    config: CONFIG,
    constants: { ClientDropsCarriedSyncOnReplan: "FALSE" },
    expect: { kind: "liveness", name: "UploadSettles" },
    why: "A replanned bind must drop a carried documentSync signed against the old access epoch or the server will refuse every retry.",
  },
];
