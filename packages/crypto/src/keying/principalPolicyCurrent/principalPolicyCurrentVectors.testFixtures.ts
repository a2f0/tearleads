import { verifyPrincipalPolicyBundleAgainstHistory } from "../principalPolicyHistory/principalPolicyBundleHistory";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import {
  finishedHistory,
  type HistoryVectorArgs,
} from "../principalPolicyHistory/principalPolicyHistoryVectors.testFixtures";
import { verifyPrincipalPolicyCurrent } from "./principalPolicyCurrent";

/*
 * What the current-policy vector tests share. A vector's history is the
 * pages a verifier accepted, with every signature of them said to verify;
 * its `current` is the artifacts checked against that history.
 */

/** The arguments of a current-policy vector. */
export interface CurrentVectorArgs extends HistoryVectorArgs {
  readonly current: unknown;
}

export interface BundleHistoryVectorArgs extends HistoryVectorArgs {
  readonly bundle: unknown;
}

interface CurrentPolicy {
  readonly stateHash: string;
  readonly version: number;
  readonly keyEpoch: number;
  readonly checkpoint: unknown;
  readonly projection: readonly unknown[];
  readonly grants: readonly unknown[];
  readonly retainedHistory: readonly {
    readonly state: { readonly stateHash: string };
    readonly projection: readonly unknown[];
    readonly grants: readonly unknown[];
  }[];
}

/** A verified current policy as a vector records it. */
function recordedCurrent(policy: CurrentPolicy) {
  return {
    stateHash: policy.stateHash,
    version: policy.version,
    keyEpoch: policy.keyEpoch,
    checkpoint: policy.checkpoint,
    projection: policy.projection,
    grants: policy.grants,
    retained: policy.retainedHistory.map((entry) => ({
      stateHash: entry.state.stateHash,
      projection: entry.projection,
      grants: entry.grants,
    })),
  };
}

async function history(args: HistoryVectorArgs) {
  return (await finishedHistory(createPrincipalPolicyHistoryVerifier, args))
    .history;
}

export async function verifyCurrent(args: CurrentVectorArgs) {
  const result = await verifyPrincipalPolicyCurrent({
    current: args.current,
    history: await history(args),
  } as never);
  if (!result.ok) throw result.error;
  return recordedCurrent(result.value);
}

export async function verifyBundleAgainstHistory(
  args: BundleHistoryVectorArgs,
) {
  const result = await verifyPrincipalPolicyBundleAgainstHistory({
    bundle: args.bundle,
    history: await history(args),
  } as never);
  if (!result.ok) throw result.error;
  const policy = result.value;
  return {
    stateHash: policy.stateHash,
    version: policy.version,
    checkpoint: policy.checkpoint,
    projection: policy.projection,
    grants: policy.grants,
    history: (policy.history ?? []).map((entry) => ({
      stateHash: entry.state.stateHash,
      projection: entry.projection,
      grants: entry.grants,
    })),
  };
}
