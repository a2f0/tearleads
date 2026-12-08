import type { VectorSignerKey } from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  type AskedPolicySignature,
  publicKeyOf,
  withPolicySignaturesSaidTo,
} from "../principalPolicy/principalPolicyVectors.testFixtures";
import { verifyPrincipalPolicyBundleAgainstHistory } from "../principalPolicyHistory/principalPolicyBundleHistory";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import {
  finishedHistory,
  type HistoryVectorArgs,
} from "../principalPolicyHistory/principalPolicyHistoryVectors.testFixtures";
import { verifyPrincipalPolicyCurrent } from "./principalPolicyCurrent";
import { verifyPrincipalPolicyCurrentMutation } from "./principalPolicyCurrentMutation";
import { verifyPrincipalPolicyCurrentSuccessor } from "./principalPolicyCurrentSuccessor";

/*
 * What the current-policy vector tests share. A vector's history is the
 * pages a verifier accepted, with every signature of them said to verify;
 * its `current` is the artifacts checked against that history, and what a
 * successor or a mutation is checked against is the current policy that
 * check issued.
 */

/** The arguments of a current-policy vector. */
export interface CurrentVectorArgs extends HistoryVectorArgs {
  readonly current: unknown;
}

export interface SuccessorVectorArgs extends CurrentVectorArgs {
  readonly successor: unknown;
  readonly signerPublicKeys: readonly VectorSignerKey[];
  readonly externalAuthority?: unknown;
}

export interface MutationVectorArgs extends CurrentVectorArgs {
  readonly artifacts: unknown;
  readonly signerUserId: unknown;
  readonly externalAuthority?: unknown;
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

async function issuedCurrent(args: CurrentVectorArgs) {
  const result = await verifyPrincipalPolicyCurrent({
    current: args.current,
    history: await history(args),
  } as never);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function verifyCurrent(args: CurrentVectorArgs) {
  return recordedCurrent(await issuedCurrent(args));
}

export async function verifySuccessor(
  signaturesVerify: boolean,
  args: SuccessorVectorArgs,
) {
  const previous = await issuedCurrent(args);
  const { value, asked } = await withPolicySignaturesSaidTo(
    signaturesVerify,
    () =>
      verifyPrincipalPolicyCurrentSuccessor({
        previous,
        current: args.successor,
        signerPublicKeys: args.signerPublicKeys.map((key) => ({
          userId: key.userId,
          signingKeyFingerprint: key.signingKeyFingerprint,
          signingPublicKey: publicKeyOf(key),
        })),
        externalAuthority: args.externalAuthority,
      } as never),
  );
  if (!value.ok) throw value.error;
  const answer: ReturnType<typeof recordedCurrent> & {
    asked: AskedPolicySignature[];
  } = { ...recordedCurrent(value.value), asked };
  return answer;
}

export async function verifyMutation(args: MutationVectorArgs) {
  const result = await verifyPrincipalPolicyCurrentMutation({
    policy: await issuedCurrent(args),
    current: args.artifacts,
    signerUserId: args.signerUserId,
    externalAuthority: args.externalAuthority,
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
