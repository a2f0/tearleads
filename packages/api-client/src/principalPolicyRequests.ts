import {
  commitOrganizationGroupPolicyOperation,
  createOrganizationGroupOperation,
  deleteOrganizationGroupOperation,
  getPrincipalMemberEnvelopesOperation,
} from "@tearleads/validators/operation";
import type {
  CommitOrganizationGroupPolicyRequest,
  CreateOrganizationGroupWithPolicyRequest,
  DeleteOrganizationGroupRequest,
} from "@tearleads/validators/request";
import type { CurrentPrincipalMemberEnvelopesResponse } from "@tearleads/validators/response";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import { principalHistoryRequest } from "./principalHistoryRequest";
import { readProjectionPolicyHistoryPages } from "./projectionPolicyHistoryPages";
import { createOrganizationGroup } from "./routes/organizations/createGroup";
import { deleteOrganizationGroup } from "./routes/organizations/deleteGroup";
import {
  commitOrganizationGroupPolicy,
  getPrincipalMemberEnvelopes,
} from "./routes/principals/policy";
import type { RequestResult, RequestResultOptions } from "./types";

export class PrincipalPolicyRequests {
  constructor(
    private readonly runtime: ApiRequestRuntime,
    private readonly clearWriterProjectionCaches: () => void,
  ) {}

  publicPages(
    source: Parameters<typeof readProjectionPolicyHistoryPages>[1],
    options: Parameters<typeof readProjectionPolicyHistoryPages>[2] = {},
  ) {
    return readProjectionPolicyHistoryPages(this.runtime, source, options);
  }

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

  createResult(
    organizationId: string,
    input: CreateOrganizationGroupWithPolicyRequest,
    options: RequestResultOptions = {},
  ) {
    const { readModelCursor, ...requestOptions } = options;
    return this.groupMutation(() =>
      principalHistoryRequest(this.runtime, {
        path: createOrganizationGroup.path(organizationId, readModelCursor),
        validator: createOrganizationGroup.isResponse,
        method: createOrganizationGroup.method,
        body: JSON.stringify(input),
        options: {
          expectedPaymentRequiredOrganizationId: organizationId,
          ...requestOptions,
        },
        operation: createOrganizationGroupOperation,
      }),
    );
  }

  deleteResult(
    organizationId: string,
    groupId: string,
    input: DeleteOrganizationGroupRequest,
    options: RequestResultOptions = {},
  ) {
    return this.groupMutation(() =>
      principalHistoryRequest(this.runtime, {
        path: deleteOrganizationGroup.path(organizationId, groupId),
        validator: deleteOrganizationGroup.isResponse,
        method: deleteOrganizationGroup.method,
        body: JSON.stringify(input),
        options: {
          expectedPaymentRequiredOrganizationId: organizationId,
          ...options,
        },
        operation: deleteOrganizationGroupOperation,
      }),
    );
  }

  /** A group write can change any projection's policy evidence. */
  private async groupMutation<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } finally {
      this.clearWriterProjectionCaches();
    }
  }

  commitResult(
    organizationId: string,
    groupId: string,
    input: CommitOrganizationGroupPolicyRequest,
    options: RequestResultOptions = {},
  ) {
    const { readModelCursor, ...requestOptions } = options;
    return this.groupMutation(() =>
      principalHistoryRequest(this.runtime, {
        path: commitOrganizationGroupPolicy.path(
          organizationId,
          groupId,
          readModelCursor,
        ),
        validator: commitOrganizationGroupPolicy.isResponse,
        method: commitOrganizationGroupPolicy.method,
        body: JSON.stringify(input),
        options: {
          expectedPaymentRequiredOrganizationId: organizationId,
          ...requestOptions,
        },
        operation: commitOrganizationGroupPolicyOperation,
      }),
    );
  }
}
