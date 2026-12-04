import {
  isHealPullNeeded,
  resetHealCatchUp,
  settleHealCatchUpAfterSync,
} from "../../../../data/documents/shared/sync/healCatchUp";

/**
 * Whether a document store runs a pass pull-only, with its queued writes kept
 * on disk: a heal was refused for coverage and the device pulls before it
 * heals again (`healCatchUpMachine.ts`).
 */
export function shouldDeferDocumentStoreQueuedWrites(
  state: object,
  /**
   * False for rotation settlement: it sends no heal, has pulled raw history
   * itself, and is not settled by a sync pass.
   */
  passCanHeal = true,
): boolean {
  return passCanHeal && isHealPullNeeded(state);
}

/** Whether a pull-only pass is owed even though nothing else is pending. */
export function isDocumentStorePullOwed(state: object): boolean {
  return isHealPullNeeded(state);
}

export function resetDocumentStoreQueuedWriteDeferral(state: object): void {
  resetHealCatchUp(state);
}

/** Settles the heal catch-up machine after a pass; true when it owes another pass. */
export function settleDocumentStoreQueuedWriteDeferralAfterSync(input: {
  /** The pass's heal committed its rotation baseline. */
  readonly acceptedRecoveryBaseline: boolean;
  readonly pullComplete: boolean;
  readonly settledPendingUpdateCount: number;
  readonly state: object;
  readonly writesDeferred: boolean | undefined;
}): boolean {
  return settleHealCatchUpAfterSync({
    owner: input.state,
    pullComplete: input.pullComplete,
    writesDeferred: input.writesDeferred,
    writesLanded:
      input.settledPendingUpdateCount > 0 || input.acceptedRecoveryBaseline,
  });
}
