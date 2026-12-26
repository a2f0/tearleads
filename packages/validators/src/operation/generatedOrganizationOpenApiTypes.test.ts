import { test } from "bun:test";
import type {
  CreateOrganizationGroupWithPolicyRequest,
  DeleteOrganizationGroupRequest,
  UpdateOrganizationProfileRequest,
  UpdateOrganizationRosterEntryRequest,
} from "../request";
import type {
  CreateOrganizationGroupResponse,
  DeleteOrganizationGroupResponse,
  OrganizationDirectoryUserResponse,
  OrganizationProfileResponse,
  OrganizationReadModelResponse,
  PaymentRequiredErrorResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type CreateGroupOperation = operations["organizations.groups.create"];
type CreateGroupPathParams = CreateGroupOperation["parameters"]["path"];
type CreateGroupRequest =
  CreateGroupOperation["requestBody"]["content"]["application/json"];
type CreateGroupResponse =
  CreateGroupOperation["responses"][200]["content"]["application/json"];
type PaymentRequiredResponse =
  CreateGroupOperation["responses"][402]["content"]["application/json"];
type DeleteGroupOperation = operations["organizations.groups.delete"];
type DeleteGroupRequest =
  DeleteGroupOperation["requestBody"]["content"]["application/json"];
type DeleteGroupResponse =
  DeleteGroupOperation["responses"][200]["content"]["application/json"];
type ReadModelOperation = operations["organizations.readModel.get"];
type ReadModelQuery = NonNullable<ReadModelOperation["parameters"]["query"]>;
type ReadModelResponse =
  ReadModelOperation["responses"][200]["content"]["application/json"];
type UpdateProfileOperation = operations["organizations.profile.update"];
type UpdateProfileRequest =
  UpdateProfileOperation["requestBody"]["content"]["application/json"];
type UpdateProfileResponse =
  UpdateProfileOperation["responses"][200]["content"]["application/json"];
type UpdateRosterOperation = operations["organizations.roster.update"];
type UpdateRosterRequest =
  UpdateRosterOperation["requestBody"]["content"]["application/json"];
type UpdateRosterResponse =
  UpdateRosterOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match organization management contracts", () => {
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/groups"]["post"],
      CreateGroupOperation
    >
  >();
  assertType<IsAssignable<CreateGroupPathParams, { organizationId: string }>>();
  assertType<
    IsAssignable<CreateGroupRequest, CreateOrganizationGroupWithPolicyRequest>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<CreateGroupResponse>,
      NormalizeWireType<CreateOrganizationGroupResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<PaymentRequiredResponse>,
      NormalizeWireType<PaymentRequiredErrorResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/groups/{groupId}"]["delete"],
      DeleteGroupOperation
    >
  >();
  assertType<
    IsAssignable<DeleteGroupRequest, DeleteOrganizationGroupRequest>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<DeleteGroupResponse>,
      NormalizeWireType<DeleteOrganizationGroupResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/read-model"]["get"],
      ReadModelOperation
    >
  >();
  assertType<IsAssignable<ReadModelQuery, { cursor?: string }>>();
  assertType<
    IsEqual<
      NormalizeWireType<ReadModelResponse>,
      NormalizeWireType<OrganizationReadModelResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/profile"]["put"],
      UpdateProfileOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<UpdateProfileRequest>,
      NormalizeWireType<UpdateOrganizationProfileRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<UpdateProfileResponse>,
      NormalizeWireType<OrganizationProfileResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/roster/{userId}"]["put"],
      UpdateRosterOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<UpdateRosterRequest>,
      NormalizeWireType<UpdateOrganizationRosterEntryRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<UpdateRosterResponse>,
      NormalizeWireType<OrganizationDirectoryUserResponse>
    >
  >();
});
