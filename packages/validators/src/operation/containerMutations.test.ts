import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { containerCreateMetadataSeedRefinement } from "../documentCreateSeedRefinements";
import { organizationProvisioningContainerKeyringRefinement } from "../organizationProvisioningRefinements";
import { organizationReadModelResponseRuntimeRefinements } from "../organizationReadModelRefinements";
import {
  ContainerCreateWithMetadataDocumentRequestSchema,
  ContainerDeleteRequestSchema,
  ContainerMutationRequestSchema,
  OrganizationReadModelHeldCursorQuerySchema,
} from "../request";
import { isContainerMutationRequest } from "../request/container";
import { isContainerCreateWithMetadataDocumentRequest } from "../request/containerMetadata";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  ContainerCreateWithMetadataDocumentResponseSchema,
  ContainerDeleteResponseSchema,
  ContainerMutationResponseSchema,
  ContainerShareResponseSchema,
} from "../response";
import { isContainerRotationResponse } from "../response/containers/container";
import { isContainerCreateWithMetadataDocumentResponse } from "../response/containers/containerMetadata";
import { expectSchemaPreservesIdentity } from "../response/response.testFixtures";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import {
  ContainerMutationPathParamsSchema,
  createContainerWithMetadataDocumentOperation,
  deleteContainerOperation,
  moveContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
} from "./containerMutations";
import { openApiDocument } from "./openapi/openApi";
import {
  createContainerDeleteResponse,
  createContainerMutation,
  createContainerMutationResponse,
  createContainerWithMetadataDocumentRequest,
  createContainerWithMetadataDocumentResponse,
  jsonRoundTrip,
} from "./openapi/openApiTestFixtures";
import { expectStringPathParam } from "./operationContract.testUtils";

const standardFailureStatuses = [400, 401, 402, 403, 404, 409, 500, 503];
const mutationOperations = [
  moveContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
] as const;

test("container mutation operations own their complete wire metadata", () => {
  for (const operation of mutationOperations) {
    expect(operation).toMatchObject({
      auth: "session",
      failureStatuses: standardFailureStatuses,
      method: "POST",
      runtimeRefinements: [
        organizationProvisioningContainerKeyringRefinement,
        ...transparencyProofOperationRefinements,
      ],
    });
  }
  // A share may also carry the sharer's read-model delta.
  expect(shareContainerOperation).toMatchObject({
    auth: "session",
    failureStatuses: standardFailureStatuses,
    method: "POST",
    query: OrganizationReadModelHeldCursorQuerySchema,
    responses: { 200: ContainerShareResponseSchema },
    runtimeRefinements: [
      organizationProvisioningContainerKeyringRefinement,
      ...organizationReadModelResponseRuntimeRefinements,
      ...transparencyProofOperationRefinements,
    ],
  });
  expect(createContainerWithMetadataDocumentOperation).toMatchObject({
    auth: "session",
    failureStatuses: standardFailureStatuses,
    method: "POST",
    runtimeRefinements: [
      organizationProvisioningContainerKeyringRefinement,
      containerCreateMetadataSeedRefinement,
      ...transparencyProofOperationRefinements,
    ],
  });
  expect(deleteContainerOperation).toMatchObject({
    auth: "session",
    body: ContainerDeleteRequestSchema,
    failureStatuses: standardFailureStatuses,
    method: "POST",
    runtimeRefinements: [...transparencyProofOperationRefinements],
  });
});

test("container deletion absence has an exact behavior code", () => {
  const schema = deleteContainerOperation.failureResponses[404];
  expect(
    schema.safeParse({
      code: CONTAINER_NOT_FOUND_ERROR_CODE,
      error: "Container not found",
    }).success,
  ).toBe(true);
  expect(schema.safeParse({ error: "Container not found" }).success).toBe(
    false,
  );
});

test("container mutation operation guards derive from canonical schemas", () => {
  expectSchemaPreservesIdentity(
    ContainerMutationRequestSchema,
    createContainerMutation(),
    isContainerMutationRequest,
  );
  expect(isContainerRotationResponse(createContainerMutationResponse())).toBe(
    true,
  );
  // An acknowledgement names its commit by hash; one without the event hash
  // acknowledges nothing the client can compare.
  const { eventHash: _eventHash, ...withoutEventHash } =
    createContainerMutationResponse();
  expect(isContainerRotationResponse(withoutEventHash)).toBe(false);

  const metadataRequest = createContainerWithMetadataDocumentRequest();
  expect(
    ContainerCreateWithMetadataDocumentRequestSchema.safeParse(metadataRequest)
      .success,
  ).toBe(true);
  expect(isContainerCreateWithMetadataDocumentRequest(metadataRequest)).toBe(
    true,
  );
  expect(
    isContainerCreateWithMetadataDocumentResponse(
      createContainerWithMetadataDocumentResponse(),
    ),
  ).toBe(true);
  expect(
    ContainerCreateWithMetadataDocumentResponseSchema.safeParse(
      createContainerWithMetadataDocumentResponse(),
    ).success,
  ).toBe(true);

  const deleteResponse = createContainerDeleteResponse();
  expect(ContainerDeleteResponseSchema.safeParse(deleteResponse).success).toBe(
    true,
  );
});

test("container mutation path parameters preserve string compatibility", () => {
  expectStringPathParam(
    ContainerMutationPathParamsSchema,
    "containerId",
    "legacy-container-id",
  );
});

test("OpenAPI declares the container keyring runtime-only invariant", () => {
  const runtimeRefinements = [
    organizationProvisioningContainerKeyringRefinement,
  ];
  for (const operation of [
    openApiDocument.paths["/containers/{containerId}/move"]?.post,
    openApiDocument.paths["/containers/{containerId}/rekey"]?.post,
    openApiDocument.paths["/containers/{containerId}/revoke"]?.post,
  ]) {
    expect(operation?.["x-tearleads-runtime-refinements"]).toEqual([
      ...runtimeRefinements,
      ...transparencyProofOperationRefinements,
    ]);
  }
  expect(
    openApiDocument.paths["/containers/{containerId}/share"]?.post?.[
      "x-tearleads-runtime-refinements"
    ],
  ).toEqual([
    ...runtimeRefinements,
    ...organizationReadModelResponseRuntimeRefinements,
    ...transparencyProofOperationRefinements,
  ]);
  // The metadata seed adds its own rule.
  expect(
    openApiDocument.paths["/containers/with-metadata-document"]?.post?.[
      "x-tearleads-runtime-refinements"
    ],
  ).toEqual([
    ...runtimeRefinements,
    containerCreateMetadataSeedRefinement,
    ...transparencyProofOperationRefinements,
  ]);

  const responseSchema =
    openApiDocument.paths["/containers/{containerId}/move"]?.post?.responses[
      "200"
    ]?.content?.["application/json"]?.schema;
  if (responseSchema === undefined) {
    throw new Error("Container mutation OpenAPI response is missing");
  }
  const invalidKeyringRelation = jsonRoundTrip({
    ...createContainerMutationResponse(),
    containerKek: {
      ...createContainerMutationResponse().containerKek,
      containerKeyEpoch: 2,
      keyringHash: null,
    },
  });

  expect(
    new Ajv2020({ strict: true }).compile(responseSchema)(
      invalidKeyringRelation,
    ),
  ).toBe(true);
  expect(
    ContainerMutationResponseSchema.safeParse(invalidKeyringRelation).success,
  ).toBe(false);
});
