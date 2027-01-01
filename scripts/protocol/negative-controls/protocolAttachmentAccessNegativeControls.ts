import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const ATTACHMENT_ACCESS_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/blob-attachments/AttachmentBindAccessState",
    `
    bind-access-skips-epoch-check | ServerChecksAccessEpoch=FALSE | BoundTargetsMatchCommittedEpoch | A bind wrapped to stale container KEK targets or manifest heads must not commit after a concurrent access-state rotation.
    bind-access-skips-writer-auth | ServerChecksWriterAuth=FALSE | BoundOnlyWhileAuthorized | A writer revoked after staging must not commit a binding.
    bind-access-consumes-stage-on-refusal | KeepStageOnRefusal=FALSE | PromotedStageMatchesBound | A bind refused for stale access state must roll back without consuming the completed stage.
    bind-access-does-not-replan | ClientReplansOnStale=FALSE | liveness:AuthorizedUnexpiredUploadBinds | An authorized uploader must replan on 409 attachment_access_state_stale instead of failing when container heads rotate mid-upload.
    bind-access-reopens-stage-on-replan | ClientReusesStage=FALSE | StageReusedWithoutReupload | Replanning after a stale-access refusal must reuse the completed DEK-encrypted stage rather than opening a second multipart stage.
    bind-access-keeps-stale-carried-sync | ClientDropsCarriedSyncOnReplan=FALSE | liveness:UploadSettles | A replanned bind must drop a carried documentSync signed against the old access epoch or the server will refuse every retry.
    `,
  );
