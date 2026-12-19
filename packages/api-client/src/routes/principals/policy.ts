import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalMemberEnvelopesOperation,
  isCommitOrganizationGroupPolicyOperationRequest,
  isCommitOrganizationGroupPolicyOperationResponse,
  isGetPrincipalMemberEnvelopesOperationResponse,
  operationRequestPathWithQuery,
} from "@tearleads/validators/operation";

export const commitOrganizationGroupPolicy = {
  isRequest: isCommitOrganizationGroupPolicyOperationRequest,
  isResponse: isCommitOrganizationGroupPolicyOperationResponse,
  method: commitOrganizationGroupPolicyOperation.method,
  path(organizationId: string, groupId: string, readModelCursor?: string) {
    return operationRequestPathWithQuery(
      commitOrganizationGroupPolicyOperation,
      { groupId, organizationId },
      { readModelCursor },
    );
  },
};

export const getPrincipalMemberEnvelopes = {
  isResponse: isGetPrincipalMemberEnvelopesOperationResponse,
  method: getPrincipalMemberEnvelopesOperation.method,
  path(
    principalType: "group" | "organization",
    principalId: string,
    stateHash: string,
  ) {
    return operationRequestPathWithQuery(
      getPrincipalMemberEnvelopesOperation,
      { principalId, principalType },
      { stateHash },
    );
  },
};
