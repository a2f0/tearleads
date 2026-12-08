import { getRustSyncClient } from "../shared/rustClient";

/**
 * Decide whether a sync lane should re-arm itself on the success path after
 * sending outgoing updates and observing how many the server settled.
 * Backed by `tearleads-client` (`ClientSyncService.SettleOutgoingPass`).
 */

export const MAX_CONSECUTIVE_REKEY_ONLY_PASSES = 3;

interface OutgoingSettlementLane {
  rekeyOnlyPassCount?: number | undefined;
}

interface OutgoingSettlementPass {
  readonly exhaustedPendingUpdateCount: number;
  readonly outgoingUpdateCount: number;
  readonly rekeyedUpdateCount: number;
  readonly settledUpdateCount: number;
}

/**
 * Record a completed pass's settlement outcome on the lane and decide whether
 * the lane should immediately re-arm.
 */
export function settleOutgoingPassAndDecideReArm(
  lane: OutgoingSettlementLane,
  pass: OutgoingSettlementPass,
): boolean {
  const response = getRustSyncClient().settleOutgoingPass({
    exhaustedPendingUpdateCount: Math.max(0, pass.exhaustedPendingUpdateCount),
    outgoingUpdateCount: Math.max(0, pass.outgoingUpdateCount),
    rekeyOnlyPassCount: Math.max(0, lane.rekeyOnlyPassCount ?? 0),
    rekeyedUpdateCount: Math.max(0, pass.rekeyedUpdateCount),
    settledUpdateCount: Math.max(0, pass.settledUpdateCount),
  });
  lane.rekeyOnlyPassCount = response.nextRekeyOnlyPassCount;
  return response.shouldRearm;
}
