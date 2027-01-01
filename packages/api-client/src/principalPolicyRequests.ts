import {
  commitOrganizationGroupPolicyOperation,
  createOrganizationGroupOperation,
  deleteOrganizationGroupOperation,
  getPrincipalMemberEnvelopesOperation,
  type JsonOperation,
} from "@tearleads/validators/operation";
import type {
  CommitOrganizationGroupPolicyRequest,
  CreateOrganizationGroupWithPolicyRequest,
  DeleteOrganizationGroupRequest,
} from "@tearleads/validators/request";
import type { CurrentPrincipalMemberEnvelopesResponse } from "@tearleads/validators/response";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import { principalHistoryRequest } from "./principalHistoryRequest";
import { createOrganizationGroup } from "./routes/organizations/createGroup";
import { deleteOrganizationGroup } from "./routes/organizations/deleteGroup";
import {
  commitOrganizationGroupPolicy,
  getPrincipalMemberEnvelopes,
} from "./routes/principals/policy";
import type { HttpMethod, RequestResult, RequestResultOptions } from "./types";

interface GroupMutationRoute<TResponse> {
  readonly isResponse: (value: unknown) => value is TResponse;
  readonly method: HttpMethod;
}

export class PrincipalPolicyRequests {
  constructor(
    private readonly runtime: ApiRequestRuntime,
    private readonly clearWriterProjectionCaches: () => void,
  ) {}

  /**
   * Every member envelope of one named state. A response that fails its
   * schema, or names another state, is a `shape` failure the caller can treat
   * as tampering; an unknown state is an HTTP 404.
   */
  memberEnvelopes(
    principalType: "group" | "organization",
    principalId: string,
    stateHash: string,
  ): Promise<RequestResult<CurrentPrincipalMemberEnvelopesResponse>> {
    return principalHistoryRequest(this.runtime, {
      path: getPrincipalMemberEnvelopes.path(
        principalType,
        principalId,
        stateHash,
      ),
      validator: (value): value is CurrentPrincipalMemberEnvelopesResponse =>
        getPrincipalMemberEnvelopes.isResponse(value) &&
        value.principalType === principalType &&
        value.principalId === principalId &&
        value.stateHash === stateHash,
      method: getPrincipalMemberEnvelopes.method,
      options: { reportErrors: false },
      operation: getPrincipalMemberEnvelopesOperation,
    });
  }

  /** A group write can change any projection's policy evidence. */
  private async sendGroupMutation<TResponse>(
    route: GroupMutationRoute<TResponse>,
    operation: JsonOperation,
    organizationId: string,
    resolvePath: () => string,
    body: unknown,
    options: RequestResultOptions,
  ): Promise<RequestResult<TResponse>> {
    try {
      return await principalHistoryRequest(this.runtime, {
        body: JSON.stringify(body),
        method: route.method,
        operation,
        options: {
          expectedPaymentRequiredOrganizationId: organizationId,
          ...options,
        },
        path: resolvePath(),
        validator: route.isResponse,
      });
    } finally {
      this.clearWriterProjectionCaches();
    }
  }

  createResult(
    organizationId: string,
    input: CreateOrganizationGroupWithPolicyRequest,
    options: RequestResultOptions = {},
  ) {
    const { readModelCursor, ...requestOptions } = options;
    return this.sendGroupMutation(
      createOrganizationGroup,
      createOrganizationGroupOperation,
      organizationId,
      () => createOrganizationGroup.path(organizationId, readModelCursor),
      input,
      requestOptions,
    );
  }

  deleteResult(
    organizationId: string,
    groupId: string,
    input: DeleteOrganizationGroupRequest,
    options: RequestResultOptions = {},
  ) {
    return this.sendGroupMutation(
      deleteOrganizationGroup,
      deleteOrganizationGroupOperation,
      organizationId,
      () => deleteOrganizationGroup.path(organizationId, groupId),
      input,
      options,
    );
  }

  commitResult(
    organizationId: string,
    groupId: string,
    input: CommitOrganizationGroupPolicyRequest,
    options: RequestResultOptions = {},
  ) {
    const { readModelCursor, ...requestOptions } = options;
    return this.sendGroupMutation(
      commitOrganizationGroupPolicy,
      commitOrganizationGroupPolicyOperation,
      organizationId,
      () =>
        commitOrganizationGroupPolicy.path(
          organizationId,
          groupId,
          readModelCursor,
        ),
      input,
      requestOptions,
    );
  }
}
