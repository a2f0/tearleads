import {
  createOrganizationOperation,
  getOrganizationDataUsageOperation,
  getOrganizationReadModelOperation,
  listAccessibleOrganizationPendingBlobDeletionsOperation,
  listOrganizationMembershipsOperation,
  listOrganizationPendingBlobDeletionsOperation,
  type PendingBlobDeletionsQuery,
  requestOrganizationLeaveOperation,
  updateOrganizationMembershipOperation,
  updateOrganizationProfileOperation,
  updateOrganizationRosterEntryOperation,
  updateOrganizationRosterTwoFactorOperation,
  withdrawOrganizationLeaveRequestOperation,
} from "@tearleads/validators/operation";
import type {
  CreateOrganizationRequest,
  UpdateOrganizationMembershipRequest,
  UpdateOrganizationProfileRequest,
  UpdateOrganizationRosterEntryRequest,
  UpdateOrganizationRosterTwoFactorRequest,
} from "@tearleads/validators/request";
import type {
  OrganizationDataUsageResponse,
  OrganizationDirectoryUserResponse,
  OrganizationMembershipResponse,
  OrganizationReadModelResponse,
} from "@tearleads/validators/response";
import type { OrganizationLeaveRequest } from "@tearleads/validators/util";
import { bindPrototypeMethods } from "../requestInternals";
import { withResourceRequestActivity } from "../resourceRequestActivity";
import type { RequestResult, RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";
import { bindTwoArgOptionalOp } from "./operationBinders";

const orgPendingBlobDeletionsInput = (
  organizationId: string,
  query: PendingBlobDeletionsQuery = {},
) => ({ params: { organizationId }, query });

/** Organization creation, read model, roster, profile, and memberships. */
export class OrganizationArea {
  readonly listOrganizationPendingBlobDeletionsResult;
  readonly listAccessibleOrganizationPendingBlobDeletionsResult;

  constructor(private readonly context: ApiClientContext) {
    this.listOrganizationPendingBlobDeletionsResult = bindTwoArgOptionalOp(
      context.transport,
      listOrganizationPendingBlobDeletionsOperation,
      orgPendingBlobDeletionsInput,
    );
    this.listAccessibleOrganizationPendingBlobDeletionsResult =
      bindTwoArgOptionalOp(
        context.transport,
        listAccessibleOrganizationPendingBlobDeletionsOperation,
        orgPendingBlobDeletionsInput,
      );
    bindPrototypeMethods(this, OrganizationArea.prototype);
  }

  createOrganization(request: CreateOrganizationRequest) {
    return this.context.transport.request(createOrganizationOperation, {
      body: request,
      params: {},
    });
  }

  createOrganizationResult(request: CreateOrganizationRequest) {
    return this.context.transport.requestResult(createOrganizationOperation, {
      body: request,
      params: {},
    });
  }

  getOrganizationReadModelResult(
    organizationId: string,
    cursor?: string,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<OrganizationReadModelResponse>> {
    return this.context.transport.requestResult(
      getOrganizationReadModelOperation,
      {
        params: { organizationId },
        query: { cursor },
      },
      options,
    );
  }

  getOrganizationDataUsageResult(
    organizationId: string,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<OrganizationDataUsageResponse>> {
    return this.context.sendResult(
      getOrganizationDataUsageOperation,
      { params: { organizationId } },
      options,
    );
  }

  updateOrganizationRosterEntry(
    organizationId: string,
    userId: string,
    input: UpdateOrganizationRosterEntryRequest,
  ) {
    return this.context.send(
      updateOrganizationRosterEntryOperation,
      { body: input, params: { organizationId, userId } },
      { expectedPaymentRequiredOrganizationId: organizationId },
    );
  }

  /** An administrator sets whether a member must sign in with two-factor. */
  updateOrganizationRosterTwoFactorResult(
    organizationId: string,
    userId: string,
    input: UpdateOrganizationRosterTwoFactorRequest,
  ): Promise<RequestResult<OrganizationDirectoryUserResponse>> {
    return this.context.transport.requestResult(
      updateOrganizationRosterTwoFactorOperation,
      { body: input, params: { organizationId, userId } },
    );
  }

  /** The session user's own organization memberships; no role required. */
  listOrganizationMemberships() {
    return this.context.send(listOrganizationMembershipsOperation, {
      params: {},
    });
  }

  updateOrganizationMembership(
    organizationId: string,
    input: UpdateOrganizationMembershipRequest,
  ): Promise<RequestResult<OrganizationMembershipResponse>> {
    return this.context.sendResult(
      updateOrganizationMembershipOperation,
      { body: input, params: { organizationId } },
      { reportErrors: false },
    );
  }

  /** Files the user's signed request to leave, or withdraws it (null). */
  setOrganizationLeaveRequest(
    organizationId: string,
    request: OrganizationLeaveRequest | null,
  ): Promise<RequestResult<OrganizationMembershipResponse>> {
    return request
      ? this.context.sendResult(
          requestOrganizationLeaveOperation,
          { body: request, params: { organizationId } },
          { reportErrors: false },
        )
      : this.context.sendResult(
          withdrawOrganizationLeaveRequestOperation,
          { params: { organizationId } },
          { reportErrors: false },
        );
  }

  updateOrganizationProfile(
    organizationId: string,
    input: UpdateOrganizationProfileRequest,
  ) {
    return withResourceRequestActivity(
      organizationId,
      { expectedPaymentRequiredOrganizationId: organizationId },
      (options) =>
        this.context.send(
          updateOrganizationProfileOperation,
          { body: input, params: { organizationId } },
          options,
        ),
    );
  }
}
