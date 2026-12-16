import {
  computePrincipalContainerGrantRoot,
  computePrincipalMemberEnvelopesRoot,
  computePrincipalMembershipRoot,
  computePrincipalProjectionRoot,
  computePrincipalStatePayloadCiphertextHash,
  makeVerifiedPrincipalPolicy,
  normalizePrincipalProjectionMembers,
  type ReferencedPrincipalHead,
  type VerifiedPrincipalPolicy,
  type VerifiedPrincipalPolicyCurrent,
} from "@tearleads/crypto";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import type {
  PrincipalPolicyBundleResponse,
  PrincipalPolicyMutationResponse,
  PrincipalStateResponse,
} from "@tearleads/validators/response";
import { canonicalKeyingJsonString } from "../../../data/keying/canonicalJson";
import { acknowledgedPrincipalPolicyCurrent } from "../principalPolicy/principalPolicyReceiptArtifacts";
import {
  type CurrentPolicyMutationInput,
  verifyCurrentPolicyMutation,
} from "./currentPolicyMutationAcknowledgement";

export { assertGroupPolicyEnvelopesMatchAcknowledgement } from "../principalPolicy/principalPolicyReceiptArtifacts";

function historyWithCurrent(
  bundle: PrincipalPolicyBundleResponse,
): PrincipalPolicyBundleResponse["previousStates"] {
  return [
    ...bundle.previousStates,
    {
      state: bundle.currentState,
      projection: bundle.currentProjection,
      grants: bundle.currentGrants,
    },
  ];
}

function isAuthoredSuccessorConsistent(
  state: Pick<
    PrincipalStateResponse,
    | "keyEpoch"
    | "keyFingerprint"
    | "prevStateHash"
    | "principalId"
    | "principalType"
    | "version"
  >,
  expectedHead: ReferencedPrincipalHead,
  previous: PrincipalStateResponse,
): boolean {
  return (
    state.principalType === expectedHead.principalType &&
    state.principalId === expectedHead.principalId &&
    state.version === expectedHead.version &&
    state.keyEpoch === expectedHead.keyEpoch &&
    state.keyFingerprint === expectedHead.keyFingerprint &&
    state.principalType === previous.principalType &&
    state.principalId === previous.principalId &&
    state.version === previous.version + 1 &&
    state.prevStateHash === previous.stateHash
  );
}

async function assertPolicyRequestCommitments(
  request: PutPrincipalPolicyRequest,
): Promise<void> {
  const projection = normalizePrincipalProjectionMembers(request.projection);
  const members = projection.map((member) => ({ userId: member.userId }));
  const [
    membershipRoot,
    memberEnvelopesRoot,
    projectionRoot,
    payloadCiphertextHash,
    grantRoot,
  ] = await Promise.all([
    computePrincipalMembershipRoot(members),
    computePrincipalMemberEnvelopesRoot(request.memberEnvelopes),
    computePrincipalProjectionRoot(projection),
    computePrincipalStatePayloadCiphertextHash(
      request.encryptedPayload.ciphertext,
    ),
    computePrincipalContainerGrantRoot(request.grants),
  ]);
  if (
    request.state.membershipRoot !== membershipRoot ||
    request.state.memberEnvelopesRoot !== memberEnvelopesRoot ||
    request.state.projectionRoot !== projectionRoot ||
    request.state.memberCount !== projection.length ||
    request.state.grantRoot !== grantRoot ||
    request.state.grantCount !== request.grants.length ||
    request.state.payloadCiphertextHash !== payloadCiphertextHash
  ) {
    throw new Error("Authored group policy commitments are invalid");
  }
}

function verifiedPolicy(input: {
  currentPolicy?: PrincipalPolicyBundleResponse | undefined;
  projection: PutPrincipalPolicyRequest["projection"];
  grants: PutPrincipalPolicyRequest["grants"];
  state: PrincipalStateResponse;
}): VerifiedPrincipalPolicy {
  const previousStates = input.currentPolicy
    ? historyWithCurrent(input.currentPolicy)
    : [];
  return makeVerifiedPrincipalPolicy({
    checkpoint: {
      principalId: input.state.principalId,
      principalType: input.state.principalType,
      stateHash: input.state.stateHash,
      version: input.state.version,
    },
    history: [
      ...previousStates,
      {
        state: input.state,
        projection: input.projection,
        grants: input.grants,
      },
    ],
    keyEpoch: input.state.keyEpoch,
    principalId: input.state.principalId,
    principalType: input.state.principalType,
    projection: input.projection,
    grants: input.grants,
    state: input.state,
    stateHash: input.state.stateHash,
    version: input.state.version,
  });
}

interface FullPolicyMutationInput {
  readonly verifiedCurrentPolicy?: never;
  readonly currentPolicy: PrincipalPolicyBundleResponse;
  readonly expectedHead: ReferencedPrincipalHead;
  readonly request: PutPrincipalPolicyRequest;
}

export function acknowledgeGroupPolicyState(
  input: CurrentPolicyMutationInput & {
    readonly response: PrincipalStateResponse;
  },
): Promise<VerifiedPrincipalPolicyCurrent>;
export function acknowledgeGroupPolicyState(
  input: FullPolicyMutationInput & {
    readonly response: PrincipalStateResponse;
  },
): Promise<VerifiedPrincipalPolicy>;
export async function acknowledgeGroupPolicyState(
  input: (FullPolicyMutationInput | CurrentPolicyMutationInput) & {
    readonly response: PrincipalStateResponse;
  },
): Promise<VerifiedPrincipalPolicy | VerifiedPrincipalPolicyCurrent> {
  if (input.verifiedCurrentPolicy !== undefined)
    return verifyCurrentPolicyMutation(input, input.response);
  await assertPolicyRequestCommitments(input.request);
  const { createdAt: _createdAt, stateHash, ...responseState } = input.response;
  const previous = input.currentPolicy.currentState;
  if (
    stateHash !== input.expectedHead.stateHash ||
    !isAuthoredSuccessorConsistent(
      input.response,
      input.expectedHead,
      previous,
    ) ||
    canonicalKeyingJsonString(responseState, "stored group policy state") !==
      canonicalKeyingJsonString(
        input.request.state,
        "authored group policy state",
      )
  ) {
    throw new Error("Group policy state acknowledgement mismatch");
  }
  return verifiedPolicy({
    currentPolicy: input.currentPolicy,
    projection: input.request.projection,
    grants: input.request.grants,
    state: input.response,
  });
}

/**
 * Rebuild an acknowledged successor from the authored request, check it
 * against the full predecessor, and return the bundle to retain with it.
 */
export async function acknowledgeGroupPolicyBundle(input: {
  readonly currentPolicy: PrincipalPolicyBundleResponse;
  readonly expectedHead: ReferencedPrincipalHead;
  readonly request: PutPrincipalPolicyRequest;
  readonly response: PrincipalPolicyMutationResponse;
}): Promise<{
  readonly bundle: PrincipalPolicyBundleResponse;
  readonly policy: VerifiedPrincipalPolicy;
}> {
  const current = await acknowledgedPrincipalPolicyCurrent(input);
  const policy = await acknowledgeGroupPolicyState({
    currentPolicy: input.currentPolicy,
    expectedHead: input.expectedHead,
    request: input.request,
    response: current.currentState,
  });
  return {
    bundle: {
      ...current,
      previousStates: historyWithCurrent(input.currentPolicy),
    },
    policy,
  };
}

/**
 * Materialize the locally signed successor before submission so dependent
 * container mutations can wrap to the exact head that will commit with it.
 * The server still performs the authoritative signature, transition, and
 * authorization checks inside the combined transaction.
 */
export function prepareAuthoredGroupPolicy(
  input: CurrentPolicyMutationInput,
): Promise<VerifiedPrincipalPolicyCurrent>;
export function prepareAuthoredGroupPolicy(
  input: FullPolicyMutationInput,
): Promise<VerifiedPrincipalPolicy>;
export async function prepareAuthoredGroupPolicy(
  input: FullPolicyMutationInput | CurrentPolicyMutationInput,
): Promise<VerifiedPrincipalPolicy | VerifiedPrincipalPolicyCurrent> {
  if (input.verifiedCurrentPolicy !== undefined)
    return verifyCurrentPolicyMutation(input);
  await assertPolicyRequestCommitments(input.request);
  const previous = input.currentPolicy.currentState;
  const state = input.request.state;
  if (!isAuthoredSuccessorConsistent(state, input.expectedHead, previous)) {
    throw new Error("Authored group policy successor is inconsistent");
  }
  return verifiedPolicy({
    currentPolicy: input.currentPolicy,
    projection: input.request.projection,
    grants: input.request.grants,
    state: {
      ...state,
      stateHash: input.expectedHead.stateHash,
      createdAt: state.signedAt,
    },
  });
}
