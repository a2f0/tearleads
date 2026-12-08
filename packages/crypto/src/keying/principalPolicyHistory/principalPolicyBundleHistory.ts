import { runVerifier, throwVerification } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type {
  PrincipalPolicyBundle,
  VerifiedPrincipalPolicy,
} from "../principalPolicy/principalPolicyTypes";
import { makeVerifiedPrincipalPolicy } from "../principalPolicy/principalPolicyTypes";
import { verifyPrincipalPolicyCurrent } from "../principalPolicyCurrent/principalPolicyCurrent";
import { verifyBundleHistoryInCore } from "./principalPolicyBundleHistoryCrossing";
import {
  ownVerifiedPrincipalPolicyHistory,
  type VerifiedPrincipalPolicyHistory,
} from "./principalPolicyHistoryTypes";

/** Check a complete bundle against locally verified history without replaying signatures. */
export function verifyPrincipalPolicyBundleAgainstHistory(input: {
  readonly bundle: PrincipalPolicyBundle;
  readonly history: VerifiedPrincipalPolicyHistory;
}): Promise<KeyingVerificationResult<VerifiedPrincipalPolicy>> {
  return runVerifier(async () => {
    const bundle = structuredClone(input.bundle);
    const capability = input.history;
    const history = ownVerifiedPrincipalPolicyHistory(capability);
    if (
      !Array.isArray(bundle.previousStates) ||
      bundle.previousStates.length !== history.currentEntry.state.version - 1
    )
      throwVerification(
        "missing_dependency",
        "principal bundle history is incomplete",
      );
    const verified = await verifyPrincipalPolicyCurrent({
      current: {
        currentState: bundle.currentState,
        currentProjection: bundle.currentProjection,
        currentGrants: bundle.currentGrants,
        currentPayload: bundle.currentPayload,
        currentMemberEnvelopes: bundle.currentMemberEnvelopes,
      },
      history: capability,
    });
    if (!verified.ok) throw verified.error;
    const current = verified.value;
    const given = [
      ...bundle.previousStates,
      {
        state: current.state,
        projection: current.projection,
        grants: current.grants,
      },
    ];
    const scope = {
      principalType: current.principalType,
      principalId: current.principalId,
      indexRootHash: history.indexRootHash,
    };
    const entries = verifyBundleHistoryInCore(scope, given);
    return makeVerifiedPrincipalPolicy({
      principalType: current.principalType,
      principalId: current.principalId,
      version: current.version,
      keyEpoch: current.keyEpoch,
      stateHash: current.stateHash,
      state: current.state,
      projection: current.projection,
      grants: current.grants,
      history: entries.map((entry) => ({
        state: entry.state,
        projection: [...entry.projection],
        grants: [...entry.grants],
      })),
      checkpoint: current.checkpoint,
    });
  });
}
