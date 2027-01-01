import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const STAGE_PROMOTION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/blob-attachments/StagePromotion",
    `
    stage-promotion-skips-digest | CheckAssembledHash=FALSE | BlobsHoldDeclaredBytes | Without the digest check, parts that assemble to other bytes are promoted as the declared blob.
    stage-promotion-ignores-expiry | PromoteRequiresUnexpired=FALSE | BlobsHoldDeclaredBytes | Promoting a stage cleanup has already claimed creates a blob whose object cleanup then deletes.
    stage-cleanup-reads-locked-row | ExpiryLocksStageRow=FALSE | BlobsHoldDeclaredBytes | Cleanup that reads a stage instead of writing its row sees it before a promotion holding it commits, and deletes the promoted blob's object.
    stage-promotion-keeps-stage | DeleteStageOnPromote=FALSE | BlobsHoldDeclaredBytes | A stage row that outlives its promotion later expires, and cleanup deletes the object the blob still stores.
    stage-promotion-reuses-blob-id | CheckRegistryOnPromote=FALSE | liveness:DereferencedBlobsAreSettled | Promoting an id the registry already holds leaves a generation whose registry row names another key, so the sweep can never reclaim it.
    blob-sweep-without-revival | ReviveOnBind=FALSE, GcRechecksReference=FALSE | SweepKeepsBoundBlobs | With neither the bind's revival nor the sweep's reference recheck, binding a dereferenced blob does not stop the sweep from deleting it; either one alone suffices.
    purge-orphans-without-blob-locks | PurgeLocksBlobs=FALSE | UnboundBlobsAreMarked | A purge that decides orphans before a concurrent detach commits leaves a shared blob unbound and unmarked, so the sweep never reclaims it.
    stage-cleanup-leaves-assembled-object | DeleteObjectAfterAbort=FALSE | NoOrphanObjects | A bind can assemble the object after cleanup reads the stage as pending; an abort that finds no upload then leaves the object with no record.
    stage-cleanup-deletes-fenced-rows | DeleteOnlyCleanedRows=FALSE | NoOrphanObjects | A sweep that loses its lease mid-batch must delete only the rows of stages it cleaned; deleting a fenced stage's row leaves its object with no record.
    stage-cleanup-strands-fenced-claims | ReclaimFencedStages=FALSE | liveness:FencedStagesAreReclaimed | A claimed stage the sweep fenced off must stay a candidate for the next sweep, or its row and object are never cleaned.
    `,
  );
