import type {
  OrganizationPolicyHistoryResponse,
  PrincipalPolicyBundleResponse,
  PrincipalPolicyMutationResponse,
  PrincipalPolicyPageResponse,
} from "@tearleads/validators/response";
import { PRINCIPAL_POLICY_HISTORY_PAGE_LIMIT } from "@tearleads/validators/util";
import { createPrincipalPolicyBundleResponse } from "./apiClientTestFactories";

export function principalPolicyBundleResponseFor(
  principalType: "group" | "organization",
  principalId: string,
  stateHash = "state-hash",
): PrincipalPolicyBundleResponse {
  const bundle = createPrincipalPolicyBundleResponse();
  for (const artifact of [bundle.currentState, bundle.currentMemberEnvelopes]) {
    artifact.principalType = principalType;
    artifact.principalId = principalId;
    artifact.stateHash = stateHash;
  }
  return bundle;
}

/** A complete one-page organization history with no evidence. */
export function organizationPolicyHistoryResponseFor(
  organizationId: string,
): OrganizationPolicyHistoryResponse {
  return {
    organizationId,
    stateHash: "state-hash",
    beforeVersion: 2,
    nextBeforeVersion: null,
    evidence: { organization: null, organizationPayloads: [], groups: [] },
  };
}

/** The head-only acknowledgement a policy write returns for `bundle`. */
export function principalPolicyAcknowledgementFor(
  bundle: PrincipalPolicyBundleResponse,
): PrincipalPolicyMutationResponse {
  const state = bundle.currentState;
  return {
    head: {
      principalType: state.principalType,
      principalId: state.principalId,
      version: state.version,
      keyEpoch: state.keyEpoch,
      stateHash: state.stateHash,
      keyFingerprint: state.keyFingerprint,
    },
    createdAt: state.createdAt,
    containerMutations: [],
  };
}

export function principalPolicyPageResponse(
  bundle: PrincipalPolicyBundleResponse,
  afterVersion = 0,
): PrincipalPolicyPageResponse {
  const previousStates = bundle.previousStates.slice(
    afterVersion,
    afterVersion + PRINCIPAL_POLICY_HISTORY_PAGE_LIMIT,
  );
  const through = afterVersion + previousStates.length;
  return {
    ...bundle,
    previousStates,
    historyPage: {
      afterVersion,
      nextAfterVersion:
        through === bundle.currentState.version - 1 ? null : through,
    },
  };
}
