import { throwVerification } from "../core/shared";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyCheckpoint,
  PrincipalPolicySignedState,
} from "./principalPolicyTypes";

/**
 * A chain's current state is not behind the local checkpoint, does not
 * conflict with it, and extends it.
 *
 * This is synchronous and reads only evidence already verified, so it stays
 * in TypeScript: crossing into `@tearleads/core` costs more than the
 * comparisons do. `verify_principal_policy_checkpoint` there is the same
 * rule, and both are held to `principal/policy_helpers.jsonl`.
 */
export function verifyPrincipalPolicyCheckpoint(input: {
  readonly chain: readonly NormalizedPrincipalPolicyStateChainEntry[];
  readonly currentState: PrincipalPolicySignedState;
  readonly localCheckpoint: PrincipalPolicyCheckpoint | null | undefined;
}): void {
  const { currentState, localCheckpoint } = input;

  if (!localCheckpoint) {
    return;
  }

  if (
    localCheckpoint.principalType !== currentState.principalType ||
    localCheckpoint.principalId !== currentState.principalId
  ) {
    throwVerification(
      "object_mismatch",
      "principal policy checkpoint does not match current principal",
    );
  }

  if (currentState.version < localCheckpoint.version) {
    throwVerification(
      "rollback",
      "principal policy state is older than the local checkpoint",
    );
  }

  if (
    currentState.version === localCheckpoint.version &&
    currentState.stateHash !== localCheckpoint.stateHash
  ) {
    throwVerification(
      "equivocation",
      "principal policy state conflicts with the local checkpoint",
    );
  }

  if (currentState.version === localCheckpoint.version) {
    return;
  }

  const checkpointEntry = input.chain.find(
    (entry) => entry.state.version === localCheckpoint.version,
  );
  if (
    !checkpointEntry ||
    checkpointEntry.state.stateHash !== localCheckpoint.stateHash
  ) {
    throwVerification(
      "stale_predecessor",
      "principal policy chain does not extend the local checkpoint",
    );
  }
}
