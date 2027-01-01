import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const PURGE_SCOPE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/SubtreePurgeScope",
    `
    subtree-purge-skips-candidate-scope | CheckCandidatePath=FALSE | DeletionStaysInScope | Subtree purge must preserve selected-root scope and pending placement work (#2485 finding 1).
    subtree-purge-skips-request-scope | CheckRequestPath=FALSE | DeletionStaysInScope | Subtree purge must preserve selected-root scope and pending placement work (#2485 finding 1).
    subtree-purge-skips-server-scope | CheckServerPath=FALSE | DeletionStaysInScope | Subtree purge must preserve selected-root scope and pending placement work (#2485 finding 1).
    subtree-purge-skips-pending-scope | CheckPendingMove=FALSE | PendingMoveSurvives | Subtree purge must preserve selected-root scope and pending placement work (#2485 finding 1).
    subtree-purge-skips-root-restore | CheckRootPendingMove=FALSE | PendingMoveSurvives | A pending restore of the selected root must preserve every candidate, including local-only content (#2485 finding 1).
    subtree-purge-skips-local-transaction-scope | CheckLocalPlacement=FALSE | DeletionStaysInScope | Local document teardown must compare its placement and ancestor chain inside the deletion transaction (#2485 finding 1).
    subtree-purge-skips-local-container-transaction-scope | CheckLocalContainerPlacement=FALSE | DeletionStaysInScope | Local folder deletion must check ancestor placement and intent in its own transaction (#2485 finding 1).
    subtree-purge-mutates-captured-scope | CaptureLocalScope=FALSE | DeletionStaysInScope | A live store update must not replace the purge's captured placement (#2485 finding 1).
    subtree-purge-ignores-settled-root-restore | CheckSettledRootPlacement=FALSE | DeletionStaysInScope | A restore hydrated from another device has no local pending intent but still cancels the captured destructive scope (#2485 finding 1).
    subtree-purge-over-strict-local | RefuseUnsettledLocal=TRUE | HonestQuiescentPurgeSucceeds | A rule that refuses every local purge keeps scope safe only by failing honest users; the success invariant must catch it.
    `,
  );
