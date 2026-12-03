import {
  isHealPullNeeded,
  resetHealCatchUp,
  settleHealCatchUpAfterSync,
} from "../../../../data/documents/shared/sync/healCatchUp";
import {
  isDocumentPeerRestorePullNeeded,
  resetDocumentPeerRestorePark,
  settleDocumentPeerRestoreAfterSync,
  shouldDeferDocumentStoreQueuedWritesWhileParked,
} from "./peerRestorePark";

/**
 * The two reasons a document store runs a pass pull-only, with its queued
 * writes kept on disk: it is parked until another user's peer is restored
 * (`peerRestorePark.ts`), or a heal was refused for coverage and the device
 * pulls before it heals again (`healCatchUpMachine.ts`).
 */
export function shouldDeferDocumentStoreQueuedWrites(
  state: object,
  /**
   * False for rotation settlement: it sends no heal, has pulled raw history
   * itself, and is not settled by a sync pass, so only a park withholds its
   * writes.
   */
  passCanHeal = true,
): boolean {
  return (
    shouldDeferDocumentStoreQueuedWritesWhileParked(state) ||
    (passCanHeal && isHealPullNeeded(state))
  );
}

/** Whether a pull-only pass is owed even though nothing else is pending. */
export function isDocumentStorePullOwed(state: object): boolean {
  return isDocumentPeerRestorePullNeeded(state) || isHealPullNeeded(state);
}

export function resetDocumentStoreQueuedWriteDeferral(state: object): void {
  resetDocumentPeerRestorePark(state);
  resetHealCatchUp(state);
}

/** Settles both machines after a pass; true when either owes another pass. */
export function settleDocumentStoreQueuedWriteDeferralAfterSync(
  input: Parameters<typeof settleDocumentPeerRestoreAfterSync>[0] & {
    /** The pass's heal committed its rotation baseline. */
    readonly acceptedRecoveryBaseline: boolean;
  },
): boolean {
  const peerRestoreOwesPass = settleDocumentPeerRestoreAfterSync(input);
  const healOwesPass = settleHealCatchUpAfterSync({
    owner: input.state,
    pullComplete: input.pullComplete,
    writesDeferred: input.writesDeferred,
    writesLanded:
      input.settledPendingUpdateCount > 0 || input.acceptedRecoveryBaseline,
  });
  return peerRestoreOwesPass || healOwesPass;
}
