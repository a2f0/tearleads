import { expect, test } from "bun:test";
import { organizationDataUsageResponseRuntimeRefinements } from "../organizationDataUsageRefinements";
import { organizationProvisioningContainerKeyringRefinement } from "../organizationProvisioningRefinements";
import { organizationReadModelResponseRuntimeRefinements } from "../organizationReadModelRefinements";
import {
  CreateOrganizationGroupWithPolicyRequestSchema,
  DeleteOrganizationGroupRequestSchema,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
  OrganizationProvisioningRequestSchema,
  OrganizationReadModelHeldCursorQuerySchema,
  OrganizationReadModelQuerySchema,
  UpdateOrganizationProfileRequestSchema,
  UpdateOrganizationRosterEntryRequestSchema,
} from "../request";
import {
  CreateOrganizationGroupResponseSchema,
  DeleteOrganizationGroupResponseSchema,
  OrganizationDataUsageResponseSchema,
  OrganizationDirectoryUserResponseSchema,
  OrganizationGroupConflictResponseSchema,
  OrganizationPresentationFailureResponseSchema,
  OrganizationProfileResponseSchema,
  OrganizationProvisioningResponseSchema,
  OrganizationReadModelFailureResponseSchema,
  OrganizationReadModelResponseSchema,
} from "../response";
import {
  PrincipalHistoryPreparationFailureResponseSchema,
  PrincipalHistoryPreparationResponseSchema,
  principalHistoryRollbackRefinement,
} from "../response/principalHistoryPreparation";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import {
  operationRequestPath,
  operationRequestPathWithQuery,
  operationRoutePath,
} from "./definition";
import {
  expectSessionContract,
  expectSessionContracts,
} from "./operationContract.testUtils";
import {
  createOrganizationGroupOperation,
  createOrganizationOperation,
  deleteOrganizationGroupOperation,
  getOrganizationDataUsageOperation,
  getOrganizationReadModelOperation,
  OrganizationGroupPathParamsSchema,
  OrganizationPathParamsSchema,
  OrganizationRosterPathParamsSchema,
  updateOrganizationProfileOperation,
  updateOrganizationRosterEntryOperation,
} from "./organizations";

const groupId = "22222222-2222-4222-8222-222222222222";
const organizationId = "11111111-1111-4111-8111-111111111111";
const userId = "33333333-3333-4333-8333-333333333333";
const readFailureStatuses = [400, 401, 403, 404, 500, 503];
const groupMutationFailureStatuses = [400, 401, 402, 403, 404, 409, 500, 503];
const groupMutationFailureOverrides = {
  409: OrganizationGroupConflictResponseSchema,
  503: PrincipalHistoryPreparationFailureResponseSchema,
};
const profileMutationFailureStatuses = [400, 401, 402, 403, 404, 500, 503];

test("create organization operation owns its HTTP contract metadata", () => {
  expectSessionContract(
    createOrganizationOperation,
    "organizations.create",
    "POST",
    [400, 401, 403, 404, 409, 410, 500, 503],
    {
      body: OrganizationProvisioningRequestSchema,
      path: "/organizations",
      responses: { 200: OrganizationProvisioningResponseSchema },
    },
    {
      409: createOrganizationOperation.failureResponses[409],
      410: createOrganizationOperation.failureResponses[410],
    },
  );
  const conflict = createOrganizationOperation.failureResponses[409];
  expect(
    conflict.safeParse({
      error: "Stale epoch",
      code: "user_key_epoch_stale",
    }).success,
  ).toBe(true);
  expect(conflict.safeParse({ error: "Root container in use" }).success).toBe(
    true,
  );
  expect(
    conflict.safeParse({ error: "Stale epoch", code: "unknown" }).success,
  ).toBe(false);
  const terminal = createOrganizationOperation.failureResponses[410];
  expect(
    terminal.safeParse({
      error: "Purged",
      code: "organization_creation_purged",
    }).success,
  ).toBe(true);
  for (const value of [
    { error: "Purged" },
    { code: "organization_creation_purged" },
    { error: "Purged", code: "unknown" },
  ]) {
    expect(terminal.safeParse(value).success).toBe(false);
  }
});

test("create organization paths are shared without parameters", () => {
  expect(operationRoutePath(createOrganizationOperation)).toBe(
    "/organizations",
  );
  expect(operationRequestPath(createOrganizationOperation, {})).toBe(
    "/organizations",
  );
});

test("get organization data usage operation owns its HTTP contract metadata", () => {
  expectSessionContract(
    getOrganizationDataUsageOperation,
    "organizations.dataUsage.get",
    "GET",
    readFailureStatuses,
    {
      params: OrganizationPathParamsSchema,
      path: "/organizations/{organizationId}/data-usage",
      responses: { 200: OrganizationDataUsageResponseSchema },
      runtimeRefinements: organizationDataUsageResponseRuntimeRefinements,
    },
    {
      403: OrganizationPresentationFailureResponseSchema,
      404: OrganizationPresentationFailureResponseSchema,
    },
  );
});

test("get organization data usage paths derive from the shared operation", () => {
  expect(operationRoutePath(getOrganizationDataUsageOperation)).toBe(
    "/organizations/:organizationId/data-usage",
  );
  expect(
    operationRequestPath(getOrganizationDataUsageOperation, {
      organizationId,
    }),
  ).toBe(`/organizations/${organizationId}/data-usage`);
  expect(() =>
    operationRequestPath(getOrganizationDataUsageOperation, {
      organizationId: "invalid",
    }),
  ).toThrow("Invalid path parameters for organizations.dataUsage.get");
});

test("organization read-model operation owns its HTTP contract", () => {
  expectSessionContract(
    getOrganizationReadModelOperation,
    "organizations.readModel.get",
    "GET",
    readFailureStatuses,
    {
      params: OrganizationPathParamsSchema,
      query: OrganizationReadModelQuerySchema,
      responses: { 200: OrganizationReadModelResponseSchema },
      runtimeRefinements: organizationReadModelResponseRuntimeRefinements,
    },
    {
      400: OrganizationReadModelFailureResponseSchema,
      403: OrganizationPresentationFailureResponseSchema,
      404: OrganizationPresentationFailureResponseSchema,
    },
  );
});

test("organization read-model paths derive from shared path and query schemas", () => {
  expect(operationRoutePath(getOrganizationReadModelOperation)).toBe(
    "/organizations/:organizationId/read-model",
  );
  for (const [query, expected] of [
    [{ cursor: "opaque+/=cursor" }, "?cursor=opaque%2B%2F%3Dcursor"],
    [{}, ""],
    [{ cursor: "" }, "?cursor="],
  ] as const) {
    expect(
      operationRequestPathWithQuery(
        getOrganizationReadModelOperation,
        { organizationId },
        query,
      ),
    ).toBe(`/organizations/${organizationId}/read-model${expected}`);
  }
  expect(() =>
    operationRequestPathWithQuery(
      getOrganizationReadModelOperation,
      { organizationId: "invalid" },
      {},
    ),
  ).toThrow("Invalid path parameters for organizations.readModel.get");
  expect(() =>
    operationRequestPathWithQuery(
      getOrganizationReadModelOperation,
      { organizationId },
      { cursor: 1 } as never,
    ),
  ).toThrow("Invalid query parameters for organizations.readModel.get");
});

test("organization management operations own their HTTP contracts", () => {
  expectSessionContracts([
    [
      createOrganizationGroupOperation,
      "organizations.groups.create",
      "POST",
      groupMutationFailureStatuses,
      {
        body: CreateOrganizationGroupWithPolicyRequestSchema,
        headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
        params: OrganizationPathParamsSchema,
        query: OrganizationReadModelHeldCursorQuerySchema,
        responses: {
          200: CreateOrganizationGroupResponseSchema,
          202: PrincipalHistoryPreparationResponseSchema,
        },
        runtimeRefinements: [
          organizationProvisioningContainerKeyringRefinement,
          principalHistoryRollbackRefinement,
          ...organizationReadModelResponseRuntimeRefinements,
          ...transparencyProofOperationRefinements,
        ],
      },
      groupMutationFailureOverrides,
    ],
    [
      deleteOrganizationGroupOperation,
      "organizations.groups.delete",
      "DELETE",
      groupMutationFailureStatuses,
      {
        body: DeleteOrganizationGroupRequestSchema,
        headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
        params: OrganizationGroupPathParamsSchema,
        responses: {
          200: DeleteOrganizationGroupResponseSchema,
          202: PrincipalHistoryPreparationResponseSchema,
        },
        runtimeRefinements: [
          organizationProvisioningContainerKeyringRefinement,
          principalHistoryRollbackRefinement,
          ...transparencyProofOperationRefinements,
        ],
      },
      groupMutationFailureOverrides,
    ],
    [
      updateOrganizationProfileOperation,
      "organizations.profile.update",
      "PUT",
      profileMutationFailureStatuses,
      {
        body: UpdateOrganizationProfileRequestSchema,
        params: OrganizationPathParamsSchema,
        responses: { 200: OrganizationProfileResponseSchema },
      },
    ],
    [
      updateOrganizationRosterEntryOperation,
      "organizations.roster.update",
      "PUT",
      profileMutationFailureStatuses,
      {
        body: UpdateOrganizationRosterEntryRequestSchema,
        params: OrganizationRosterPathParamsSchema,
        responses: { 200: OrganizationDirectoryUserResponseSchema },
      },
    ],
  ]);
});

test("organization management paths derive from shared operations", () => {
  expect(
    operationRequestPath(createOrganizationGroupOperation, { organizationId }),
  ).toBe(`/organizations/${organizationId}/groups`);
  expect(
    operationRequestPath(deleteOrganizationGroupOperation, {
      groupId,
      organizationId,
    }),
  ).toBe(`/organizations/${organizationId}/groups/${groupId}`);
  expect(
    operationRequestPath(updateOrganizationProfileOperation, {
      organizationId,
    }),
  ).toBe(`/organizations/${organizationId}/profile`);
  expect(
    operationRequestPath(updateOrganizationRosterEntryOperation, {
      organizationId,
      userId,
    }),
  ).toBe(`/organizations/${organizationId}/roster/${userId}`);
  expect(() =>
    operationRequestPath(deleteOrganizationGroupOperation, {
      groupId: "invalid",
      organizationId,
    }),
  ).toThrow("Invalid path parameters for organizations.groups.delete");
});
