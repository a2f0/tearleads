import { test } from "bun:test";
import type {
  CreateOrganizationGroupWithPolicyRequest,
  DeleteOrganizationGroupRequest,
  UpdateOrganizationProfileRequest,
  UpdateOrganizationRosterEntryRequest,
} from "../../request";
import type {
  CreateOrganizationGroupResponse,
  DeleteOrganizationGroupResponse,
  OrganizationDirectoryUserResponse,
  OrganizationProfileResponse,
  OrganizationReadModelResponse,
  PaymentRequiredErrorResponse,
} from "../../response";
import {
  assertTypes,
  type IsAssignable,
  type OperationJsonRequest,
  type OperationPathParams,
  type OperationQueryParams,
  type PathOperationMatches,
  type RequestWireEqual,
  type ResponseWireAssignable,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match organization management contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/organizations/{organizationId}/groups",
        "post",
        "organizations.groups.create"
      >,
      IsAssignable<
        OperationPathParams<"organizations.groups.create">,
        { organizationId: string }
      >,
      IsAssignable<
        OperationJsonRequest<"organizations.groups.create">,
        CreateOrganizationGroupWithPolicyRequest
      >,
      ResponseWireAssignable<
        "organizations.groups.create",
        CreateOrganizationGroupResponse
      >,
      ResponseWireEqual<
        "organizations.groups.create",
        PaymentRequiredErrorResponse,
        402
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/groups/{groupId}",
        "delete",
        "organizations.groups.delete"
      >,
      IsAssignable<
        OperationJsonRequest<"organizations.groups.delete">,
        DeleteOrganizationGroupRequest
      >,
      ResponseWireAssignable<
        "organizations.groups.delete",
        DeleteOrganizationGroupResponse
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/read-model",
        "get",
        "organizations.readModel.get"
      >,
      IsAssignable<
        OperationQueryParams<"organizations.readModel.get">,
        { cursor?: string }
      >,
      ResponseWireEqual<
        "organizations.readModel.get",
        OrganizationReadModelResponse
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/profile",
        "put",
        "organizations.profile.update"
      >,
      RequestWireEqual<
        "organizations.profile.update",
        UpdateOrganizationProfileRequest
      >,
      ResponseWireEqual<
        "organizations.profile.update",
        OrganizationProfileResponse
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/roster/{userId}",
        "put",
        "organizations.roster.update"
      >,
      RequestWireEqual<
        "organizations.roster.update",
        UpdateOrganizationRosterEntryRequest
      >,
      ResponseWireEqual<
        "organizations.roster.update",
        OrganizationDirectoryUserResponse
      >,
    ]
  >();
});
