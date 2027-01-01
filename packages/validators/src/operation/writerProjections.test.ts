import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  ContainerWriterProjectionBatchFailureSchema,
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_PROJECTION_ERROR_CODES,
  DOCUMENT_SYNC_ERROR_CODES,
  DocumentWriterProjectionBatchFailureSchema,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "../response";
import {
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "../response/writerProjectionQuery";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import {
  containerWriterProjectionQueryRuntimeRefinements,
  documentWriterProjectionQueryRuntimeRefinements,
} from "../writerProjectionRefinements";
import { openApiDocument } from "./openapi/openApi";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  jsonRoundTrip,
} from "./openapi/openApiTestFixtures";
import {
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "./writerProjections";

test("writer projection query operations own their complete wire metadata", () => {
  expect(queryContainerWriterProjectionsOperation).toMatchObject({
    auth: "session",
    failureStatuses: [400, 401, 409, 500, 503],
    method: "POST",
    path: "/containers/writer-projections/query",
    runtimeRefinements: [
      ...containerWriterProjectionQueryRuntimeRefinements,
      ...transparencyProofOperationRefinements,
    ],
  });
  expect(queryDocumentWriterProjectionsOperation).toMatchObject({
    auth: "session",
    failureStatuses: [400, 401, 409, 500, 503],
    method: "POST",
    path: "/documents/writer-projections/query",
    runtimeRefinements: [
      ...documentWriterProjectionQueryRuntimeRefinements,
      ...transparencyProofOperationRefinements,
    ],
  });
  expect(
    ContainerWriterProjectionBatchFailureSchema.safeParse({
      code: CONTAINER_NOT_FOUND_ERROR_CODE,
      error: "Container not found",
      status: 404,
    }).success,
  ).toBe(true);
  expect(
    DocumentWriterProjectionBatchFailureSchema.safeParse({
      code: DOCUMENT_NOT_FOUND_ERROR_CODE,
      error: "Document not found",
      status: 404,
    }).success,
  ).toBe(true);
});

test("writer projection query guards validate the hash-cited batch wire", () => {
  const { policyEvidence: containerEvidence, ...containerPath } =
    createContainerWriterProjectionResponse();
  const containerBatch = encodeContainerWriterProjectionBatch({
    policyEvidenceByOrganization: {
      [containerPath.organizationId]: containerEvidence,
    },
    results: [
      { containerId: containerPath.containerId, projection: containerPath },
    ],
  });
  expect(isQueryContainerWriterProjectionsWireResponse(containerBatch)).toBe(
    true,
  );
  const { policyEvidence: documentEvidence, ...documentProjection } =
    createDocumentWriterProjectionResponse();
  const organizationId =
    documentProjection.authorizingContainerPaths[0]?.organizationId ?? "org-1";
  const documentBatch = encodeDocumentWriterProjectionBatch({
    policyEvidenceByOrganization: { [organizationId]: documentEvidence },
    results: [
      {
        documentId: documentProjection.documentId,
        organizationId,
        projection: documentProjection,
      },
    ],
  });
  expect(isQueryDocumentWriterProjectionsWireResponse(documentBatch)).toBe(
    true,
  );
  expect(
    isQueryContainerWriterProjectionsWireResponse({
      ...containerBatch,
      bundles: {},
    }),
  ).toBe(false);
});

test("document writer projection batch failure codes remain explicit", () => {
  for (const code of [
    ...Object.values(DOCUMENT_PROJECTION_ERROR_CODES),
    DOCUMENT_NOT_FOUND_ERROR_CODE,
  ]) {
    expect(
      DocumentWriterProjectionBatchFailureSchema.safeParse({
        code,
        error: "Projection conflict",
        status: 409,
      }).success,
    ).toBe(true);
  }
  expect(
    DocumentWriterProjectionBatchFailureSchema.safeParse({
      code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
      error: "Sync-only conflict",
      status: 409,
    }).success,
  ).toBe(false);
  expect(
    DocumentWriterProjectionBatchFailureSchema.safeParse({
      code: "unknown",
      error: "Projection conflict",
      status: 409,
    }).success,
  ).toBe(false);
});

test("OpenAPI declares the runtime-only path, KEK count, and bundle invariants", () => {
  const operation =
    openApiDocument.paths["/containers/writer-projections/query"]?.post;
  const responseSchema =
    operation?.responses["200"]?.content?.["application/json"]?.schema;
  if (responseSchema === undefined) {
    throw new Error(
      "Container writer projection query response schema missing",
    );
  }

  expect(operation?.["x-tearleads-runtime-refinements"]).toEqual([
    ...containerWriterProjectionQueryRuntimeRefinements,
    ...transparencyProofOperationRefinements,
  ]);

  const { policyEvidence, ...containerPath } =
    createContainerWriterProjectionResponse();
  const wire = encodeContainerWriterProjectionBatch({
    policyEvidenceByOrganization: {
      [containerPath.organizationId]: policyEvidence,
    },
    results: [
      { containerId: containerPath.containerId, projection: containerPath },
    ],
  });
  const firstResult = wire.results[0];
  if (!firstResult || "failure" in firstResult) {
    throw new Error("Expected container batch projection item");
  }
  const validate = new Ajv2020({ strict: true }).compile(responseSchema);
  for (const mismatched of [
    {
      ...wire,
      results: [
        {
          ...firstResult,
          projection: { ...firstResult.projection, containerKeks: [] },
        },
      ],
    },
    { ...wire, bundles: {} },
    {
      ...wire,
      results: [
        {
          ...firstResult,
          projection: {
            ...firstResult.projection,
            path: ["uncited-elsewhere"],
          },
        },
      ],
    },
  ].map(jsonRoundTrip)) {
    expect(validate(mismatched)).toBe(true);
    expect(
      queryContainerWriterProjectionsOperation.responses[200].safeParse(
        mismatched,
      ).success,
    ).toBe(false);
  }
});
