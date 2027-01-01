import {
  commitOrganizationGroupPolicyOperation,
  createOrganizationGroupOperation,
  deleteOrganizationGroupOperation,
  getPrincipalMemberEnvelopesOperation,
  operationRequestPathForInput,
  operationRequestPathWithQuery,
} from "@tearleads/validators/operation";
import type {
  CommitOrganizationGroupPolicyRequest,
  CreateOrganizationGroupWithPolicyRequest,
  DeleteOrganizationGroupRequest,
} from "@tearleads/validators/request";
import type { CurrentPrincipalMemberEnvelopesResponse } from "@tearleads/validators/response";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import {
  type OkJsonOperation,
  type OkResponse,
  okResponseGuard,
} from "./operationResponse";
import type { JsonOperationRequestInput } from "./operationTransport";
import { principalHistoryRequest } from "./principalHistoryRequest";
import type { RequestResult, RequestResultOptions } from "./types";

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
    const operation = getPrincipalMemberEnvelopesOperation;
    const isMemberEnvelopes = okResponseGuard(operation);
    return principalHistoryRequest(this.runtime, {
      path: operationRequestPathWithQuery(
        operation,
        { principalId, principalType },
        { stateHash },
      ),
      validator: (value): value is CurrentPrincipalMemberEnvelopesResponse =>
        isMemberEnvelopes(value) &&
        value.principalType === principalType &&
        value.principalId === principalId &&
        value.stateHash === stateHash,
      method: operation.method,
      options: { reportErrors: false },
      operation,
    });
  }

  /** A group write can change any projection's policy evidence. */
  private async sendGroupMutation<Operation extends OkJsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    organizationId: string,
    options: RequestResultOptions,
  ): Promise<RequestResult<OkResponse<Operation>>> {
    try {
      return await principalHistoryRequest(this.runtime, {
        body: JSON.stringify(input.body),
        method: operation.method,
        operation,
        options: {
          expectedPaymentRequiredOrganizationId: organizationId,
          ...options,
        },
        path: operationRequestPathForInput(
          operation,
          input.params,
          input.query,
        ),
        validator: okResponseGuard(operation),
      });
    } finally {
      this.clearWriterProjectionCaches();
    }
  }

  createResult(
    organizationId: string,
    body: CreateOrganizationGroupWithPolicyRequest,
    { readModelCursor, ...options }: RequestResultOptions = {},
  ) {
    return this.sendGroupMutation(
      createOrganizationGroupOperation,
      { body, params: { organizationId }, query: { readModelCursor } },
      organizationId,
      options,
    );
  }

  deleteResult(
    organizationId: string,
    groupId: string,
    body: DeleteOrganizationGroupRequest,
    options: RequestResultOptions = {},
  ) {
    return this.sendGroupMutation(
      deleteOrganizationGroupOperation,
      { body, params: { groupId, organizationId } },
      organizationId,
      options,
    );
  }

  commitResult(
    organizationId: string,
    groupId: string,
    body: CommitOrganizationGroupPolicyRequest,
    { readModelCursor, ...options }: RequestResultOptions = {},
  ) {
    return this.sendGroupMutation(
      commitOrganizationGroupPolicyOperation,
      { body, params: { groupId, organizationId }, query: { readModelCursor } },
      organizationId,
      options,
    );
  }
}
