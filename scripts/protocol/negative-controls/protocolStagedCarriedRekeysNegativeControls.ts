import { modelNegativeControls } from "./protocolNegativeControlConfig";

export const STAGED_CARRIED_REKEYS_NEGATIVE_CONTROLS = modelNegativeControls(
  "formal/tla/container-keying/StagedCarriedRekeys",
  `
  staged-carried-rekey-upload-leaks-committed | StageIsolatedFromCommitted=FALSE | UncommittedStageInvisible | Uploading a staged chunk must not mutate committed container keying state before atomic promotion (#3602).
  staged-carried-rekey-partial-commit-strands-descendant | AtomicPromotion=FALSE | GrantedPathNeverStranded | Committing the primary rotation and only part of the staged descendants leaves deeper owed levels stranded (#3602).
  staged-carried-rekey-incomplete-stage-strands-descendant | RequireCompleteClosure=FALSE | GrantedPathNeverStranded | Promoting a stage missing owed descendant entries strands the omitted levels (#3602).
  staged-carried-rekey-commits-stale-entry | CheckStalenessAtPromote=FALSE | NoStaleEntryCommitted | Promotion must refuse staged entries whose cited manifest, principal policy, or user device head advanced before commit (#3602).
  staged-carried-rekey-commits-stale-child-parent-chain | CheckParentChainAtPromote=FALSE | NoStaleChildParentCitation | Promotion must refuse a staged child entry citing an outdated speculative parent manifest hash or key epoch after its staged parent was re-signed (#3602).
  staged-carried-rekey-promotes-expired-stage | RequireUnexpiredOnPromote=FALSE | OnlyUnexpiredStagePromotes | Promotion must lock the stage row and refuse expired stages (#3602).
  staged-carried-rekey-sweep-deletes-live-stage | SweepOnlyExpired=FALSE | SweepOnlyRemovesExpiredStages | The expiry sweep must never delete an unexpired open stage (#3602).
  staged-carried-rekey-replays-promoted-stage | DeleteStageOnPromote=FALSE | StageConsumedOnce | Promotion must delete the stage row inside the committing transaction so it cannot be replayed (#3602).
  `,
);
