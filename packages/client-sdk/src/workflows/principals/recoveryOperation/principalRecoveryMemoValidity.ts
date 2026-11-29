import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { getOrCreatePrincipalPolicyCoordinator } from "../../../data/principals/principalPolicyCoordinator";
import type { RecoveredPrincipalPolicyHistory } from "../historyRecovery/principalHistoryRecoveryTypes";
import type {
  PrincipalRecoveryContext,
  RecoveredPolicyDirectory,
} from "./principalRecoveryDirectory";

/** What keeps a memo entry valid beyond its producer's lease. */
export interface PrincipalRecoveryMemoValidity<T> {
  /** Organization hint epoch; production records it before its reads. */
  readonly epoch: () => number;
  /** No durable pin has moved past or forked from a memoized head. */
  readonly covers: (value: T) => Promise<boolean>;
}

type PinnedHead = Pick<
  ReferencedPrincipalHead,
  "principalType" | "principalId" | "version" | "stateHash"
>;

/**
 * Whether no durable pin has moved past or forked from any of `heads`. The
 * pins are one read, compared in head order: the first uncovered head
 * answers, and a pin after it is not interpreted.
 */
async function pinsCover(
  input: PrincipalRecoveryContext,
  heads: readonly PinnedHead[],
): Promise<boolean> {
  const pinOf = await new KeyingCheckpointRepository(
    input.execSql,
  ).loadPrincipalPolicyCheckpoints(heads);
  return heads.every((head) => {
    const pin = pinOf(head);
    return (
      !pin ||
      pin.version < head.version ||
      (pin.version === head.version && pin.stateHash === head.stateHash)
    );
  });
}

function organizationEpoch(input: PrincipalRecoveryContext) {
  return () =>
    getOrCreatePrincipalPolicyCoordinator(input.execSql).recoveryEpoch(
      input.organizationId,
    );
}

/** A directory names every group head; a newer pin on any of them evicts it. */
export function directoryMemoValidity(
  input: PrincipalRecoveryContext,
): PrincipalRecoveryMemoValidity<RecoveredPolicyDirectory> {
  return {
    epoch: organizationEpoch(input),
    covers: (directory) =>
      pinsCover(input, [
        directory.policy.state,
        ...directory.descriptor.groupHeads,
      ]),
  };
}

export function adminsMemoValidity(
  input: PrincipalRecoveryContext,
  expectedHead: PinnedHead,
): PrincipalRecoveryMemoValidity<RecoveredPrincipalPolicyHistory> {
  return {
    epoch: organizationEpoch(input),
    covers: () => pinsCover(input, [expectedHead]),
  };
}
