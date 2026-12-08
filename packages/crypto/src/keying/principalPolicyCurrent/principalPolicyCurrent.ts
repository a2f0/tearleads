import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type {
  PrincipalPolicyCurrent,
  PrincipalPolicyStateChainEntry,
  VerifiedPrincipalPolicyCurrent,
} from "../principalPolicy/principalPolicyTypes";
import {
  ownVerifiedPrincipalPolicyHistory,
  type VerifiedPrincipalPolicyHistory,
} from "../principalPolicyHistory/principalPolicyHistoryTypes";
import { verifyCurrentInCore } from "./principalPolicyCurrentCrossing";
import { issueVerifiedPrincipalPolicyCurrent } from "./principalPolicyCurrentEvidence";
import { verifyOversizedCurrent } from "./principalPolicyCurrentOversized";

export type {
  PrincipalPolicyCurrent,
  VerifiedPrincipalPolicyCurrent,
} from "../principalPolicy/principalPolicyTypes";

// Adapt owned readonly evidence to the mutable arrays in policy result types.
function mutableEntry(entry: PrincipalPolicyStateChainEntry) {
  return {
    state: structuredClone(entry.state),
    projection: entry.projection.map((member) => ({ ...member })),
    grants: entry.grants.map((grant) => ({ ...grant })),
  };
}

/**
 * Authenticate current keying artifacts against a prefix already verified by
 * this runtime. The returned history contains only explicitly retained entries.
 */
export function verifyPrincipalPolicyCurrent(input: {
  readonly current: PrincipalPolicyCurrent;
  readonly history: VerifiedPrincipalPolicyHistory;
}): Promise<KeyingVerificationResult<VerifiedPrincipalPolicyCurrent>> {
  return runVerifier(async () => {
    const current = structuredClone(input.current);
    const history = ownVerifiedPrincipalPolicyHistory(input.history);
    const expected = history.currentEntry;
    const retained = history.retainedEntries.map(mutableEntry);
    const toVerify = { current, expected: expected.state };
    const entry =
      verifyCurrentInCore(toVerify) ?? (await verifyOversizedCurrent(toVerify));
    return issueVerifiedPrincipalPolicyCurrent(
      {
        principalType: entry.state.principalType,
        principalId: entry.state.principalId,
        version: entry.state.version,
        keyEpoch: entry.state.keyEpoch,
        stateHash: entry.state.stateHash,
        state: entry.state,
        projection: entry.projection,
        grants: entry.grants,
        retainedHistory: retained,
        checkpoint: {
          principalType: entry.state.principalType,
          principalId: entry.state.principalId,
          version: entry.state.version,
          stateHash: entry.state.stateHash,
        },
      },
      history.latestAuthority,
    );
  });
}
