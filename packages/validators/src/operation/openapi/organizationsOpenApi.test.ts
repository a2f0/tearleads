import { expect, test } from "bun:test";
import { KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY } from "../../request";
import { ORGANIZATION_READ_MODEL_ERROR_CODES } from "../../response";
import {
  expectOpenApiOperationContract,
  expectOrganizationProvisioningOpenApiFields,
  requireOpenApiOperation,
} from "../operationContract.testUtils";
import {
  createOrganizationGroupOperation,
  createOrganizationOperation,
  getOrganizationDataUsageOperation,
  getOrganizationReadModelOperation,
} from "../organizations";

const bearerSecurity = [{ bearerAuth: [] }];
const readResponses = ["200", "400", "401", "403", "404", "500", "503"];

test("create organization OpenAPI documents its shared contract", () => {
  const createOrganizationPost = requireOpenApiOperation(
    "/organizations",
    "post",
  );
  expectOpenApiOperationContract(createOrganizationPost, {
    operationId: "organizations.create",
    parameterMatches: [
      {
        in: "header",
        name: KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
        required: false,
      },
    ],
    responses: ["200", "400", "401", "403", "404", "409", "410", "500", "503"],
    runtimeRefinements: createOrganizationOperation.runtimeRefinements,
    security: bearerSecurity,
  });
  expect(createOrganizationPost.responses["410"]).toMatchObject({
    description: "Gone",
    content: {
      "application/json": {
        schema: {
          properties: { code: { const: "organization_creation_purged" } },
          required: ["code", "error"],
          additionalProperties: false,
        },
      },
    },
  });
  expectOrganizationProvisioningOpenApiFields(createOrganizationPost);
});

test("organization data usage OpenAPI documents its shared contract", () => {
  expectOpenApiOperationContract(
    requireOpenApiOperation(
      "/organizations/{organizationId}/data-usage",
      "get",
    ),
    {
      operationId: "organizations.dataUsage.get",
      parameterMatches: [
        { in: "path", name: "organizationId", required: true },
      ],
      responses: readResponses,
      runtimeRefinements: getOrganizationDataUsageOperation.runtimeRefinements,
      security: bearerSecurity,
    },
  );
});

test("organization read-model OpenAPI documents path, query, and response", () => {
  const operation = requireOpenApiOperation(
    "/organizations/{organizationId}/read-model",
    "get",
  );
  expectOpenApiOperationContract(operation, {
    operationId: "organizations.readModel.get",
    parameterMatches: [
      { in: "path", name: "organizationId", required: true },
      { in: "query", name: "cursor", required: false },
    ],
    responses: readResponses,
    runtimeRefinements: getOrganizationReadModelOperation.runtimeRefinements,
  });
  expect(
    operation.responses["400"]?.content?.["application/json"]?.schema,
  ).toMatchObject({
    properties: {
      code: { const: ORGANIZATION_READ_MODEL_ERROR_CODES.cursorInvalid },
    },
    required: ["error"],
  });
});

test("organization management OpenAPI documents shared contracts", () => {
  const [createGroup, deleteGroup, updateProfile, updateRoster] = [
    requireOpenApiOperation("/organizations/{organizationId}/groups", "post"),
    requireOpenApiOperation(
      "/organizations/{organizationId}/groups/{groupId}",
      "delete",
    ),
    requireOpenApiOperation("/organizations/{organizationId}/profile", "put"),
    requireOpenApiOperation(
      "/organizations/{organizationId}/roster/{userId}",
      "put",
    ),
  ] as const;

  expectOpenApiOperationContract(createGroup, {
    operationId: "organizations.groups.create",
    responses: [
      "200",
      "202",
      "400",
      "401",
      "402",
      "403",
      "404",
      "409",
      "500",
      "503",
    ],
    runtimeRefinements: createOrganizationGroupOperation.runtimeRefinements,
  });
  expect(
    createGroup.requestBody?.content["application/json"]?.schema.required,
  ).toEqual(["groupId", "initialGroupPolicy", "organizationPolicy"]);
  expect(deleteGroup.operationId).toBe("organizations.groups.delete");
  expect(deleteGroup.parameters[0]).toMatchObject({ name: "organizationId" });
  expect(deleteGroup.parameters[1]).toMatchObject({ name: "groupId" });
  expect(updateProfile.operationId).toBe("organizations.profile.update");
  expect(
    updateProfile.requestBody?.content["application/json"]?.schema.required,
  ).toEqual(["profileDocumentId"]);
  expect(updateRoster.operationId).toBe("organizations.roster.update");
  expect(updateRoster.requestBody).toBeDefined();
  expect(updateRoster.parameters[0]).toMatchObject({ name: "organizationId" });
  expect(updateRoster.parameters[1]).toMatchObject({ name: "userId" });
  for (const operation of [
    createGroup,
    deleteGroup,
    updateProfile,
    updateRoster,
  ]) {
    expect(operation.security).toEqual(bearerSecurity);
  }
});
