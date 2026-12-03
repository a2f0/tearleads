import {
  isHealPullNeeded,
  recordHealRefused,
  resetHealCatchUp,
  settleHealCatchUpAfterSync,
} from "../../../data/documents/shared/sync/healCatchUp";
import {
  isMetadataPeerRestorePullNeeded,
  resetMetadataPeerRestorePark,
  settleMetadataPeerRestoreAfterSync,
  shouldDeferMetadataQueuedWritesWhileParked,
} from "./metadataPeerRebase";
import type { ContainerMetadataState } from "./metadataTypes";

/**
 * The two reasons a folder's metadata runs a pass pull-only, with its queued
 * writes kept on disk: it is parked until another user's peer is restored
 * (`metadataPeerRebase.ts`), or a heal was refused for coverage and the
 * device pulls before it heals again (`healCatchUpMachine.ts`).
 */
export function shouldDeferMetadataQueuedWrites(
  metadataState: ContainerMetadataState,
): boolean {
  return (
    shouldDeferMetadataQueuedWritesWhileParked(metadataState) ||
    isHealPullNeeded(metadataState)
  );
}

/** Whether a pull-only pass is owed even though nothing else is pending. */
export function isMetadataPullOwed(
  metadataState: ContainerMetadataState,
): boolean {
  return (
    isMetadataPeerRestorePullNeeded(metadataState) ||
    isHealPullNeeded(metadataState)
  );
}

export function resetMetadataQueuedWriteDeferral(
  metadataState: ContainerMetadataState,
): void {
  resetMetadataPeerRestorePark(metadataState);
  resetHealCatchUp(metadataState);
}

/** Settles both machines after a pass; true when either owes another pass. */
export function settleMetadataQueuedWriteDeferralAfterSync(
  input: Parameters<typeof settleMetadataPeerRestoreAfterSync>[0] & {
    /** The pass's heal committed its rotation baseline. */
    readonly acceptedRecoveryBaseline: boolean;
  },
): boolean {
  const peerRestoreOwesPass = settleMetadataPeerRestoreAfterSync(input);
  const healOwesPass = settleHealCatchUpAfterSync({
    owner: input.metadataState,
    pullComplete: input.pullComplete,
    writesDeferred: input.writesDeferred,
    writesLanded:
      input.settledPendingUpdateCount > 0 || input.acceptedRecoveryBaseline,
  });
  return peerRestoreOwesPass || healOwesPass;
}

/**
 * The metadata pass's answer to a heal refused for coverage: the first
 * refusal asks the host for the pull-only pass that brings the history the
 * heal lacked, and one that follows a drained pull stays terminal. A caller
 * that cannot ask for a pass gets no answer, so the refusal stays terminal.
 */
export function metadataPullBeforeHeal(input: {
  readonly isCurrent: () => boolean;
  readonly metadataState: ContainerMetadataState;
  readonly onDurableStateNeedsReload?: (() => void) | undefined;
}): (() => boolean) | undefined {
  const requestPass = input.onDurableStateNeedsReload;
  if (!requestPass) return undefined;
  return () => {
    if (!input.isCurrent()) return false;
    const pulls = recordHealRefused(input.metadataState);
    if (pulls) requestPass();
    return pulls;
  };
}
