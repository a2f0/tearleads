import {
  KeyingVerificationError,
  type VerifiedPrincipalPolicyCurrent,
  type VerifiedPrincipalPolicySelection,
  verifyPrincipalPolicyCheckpoint,
} from "@tearleads/crypto";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import {
  type LoadedPrincipalPolicyCheckpoints,
  loadPrincipalPolicyCheckpointSet,
  principalPolicyKey,
  storedPrincipalPolicyCheckpoints,
} from "./keyingCheckpointPersistence";

export class PrincipalAuthorizationCheckpointUnavailableError extends KeyingVerificationError {
  constructor() {
    super(
      "missing_dependency",
      "Public authorization cannot connect to the latest durable checkpoint",
    );
  }
}

/**
 * Validate public evidence or a verified private ancestry bridge without
 * admitting pins. `loaded` is the rows the caller read in this transaction,
 * with no write since, for a set that covers `policies`; a policy it did not
 * read is refused.
 */
export async function validatePrincipalAuthorizationCheckpoints(
  tx: ClientSQLiteTransactionScope,
  policies: readonly (
    | VerifiedPrincipalPolicySelection
    | VerifiedPrincipalPolicyCurrent
  )[],
  loaded?: LoadedPrincipalPolicyCheckpoints,
): Promise<void> {
  const stored = storedPrincipalPolicyCheckpoints(
    loaded ?? (await loadPrincipalPolicyCheckpointSet(tx, policies)),
    policies,
  );
  for (const policy of policies) {
    const checkpoint = stored.get(principalPolicyKey(policy));
    if (!checkpoint) continue;
    const matchingHead = policies.filter(
      (other) =>
        other.principalType === policy.principalType &&
        other.principalId === policy.principalId &&
        other.stateHash === policy.stateHash,
    );
    const chain = matchingHead.flatMap((other) => other.retainedHistory);
    if (
      checkpoint.version > policy.version ||
      (checkpoint.version < policy.version &&
        !chain.some(({ state }) => state.version === checkpoint.version))
    )
      throw new PrincipalAuthorizationCheckpointUnavailableError();
    verifyPrincipalPolicyCheckpoint({
      chain,
      currentState: policy.state,
      localCheckpoint: checkpoint,
    });
  }
}
