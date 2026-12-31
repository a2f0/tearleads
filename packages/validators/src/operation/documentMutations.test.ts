import { expect, test } from "bun:test";
import { documentLinkSetPathRefinement } from "../documentSyncRefinements";
import {
  DocumentCreateRequestSchema,
  DocumentLinkSetMutationRequestSchema,
  DocumentPurgeRequestSchema,
} from "../request";
import {
  DocumentCreateResponseSchema,
  DocumentLinkSetMutationResponseSchema,
  DocumentMutationFailureResponseSchema,
  DocumentPurgeProofResponseSchema,
  DocumentPurgeResponseSchema,
} from "../response";
import { PrincipalHistoryPreparationFailureResponseSchema } from "../response/principalHistoryPreparation";
import { expectSchemaPreservesIdentity } from "../response/response.testFixtures";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import {
  createDocumentOperation,
  DocumentMutationPathParamsSchema,
  getDocumentPurgeProofOperation,
  isCreateDocumentOperationRequest,
  isCreateDocumentOperationResponse,
  isDocumentLinkSetMutationOperationRequest,
  isDocumentLinkSetMutationOperationResponse,
  isGetDocumentPurgeProofOperationResponse,
  isPurgeDocumentOperationRequest,
  isPurgeDocumentOperationResponse,
  linkDocumentOperation,
  purgeDocumentOperation,
  unlinkDocumentOperation,
} from "./documentMutations";
import { DocumentSyncPathParamsSchema } from "./documentSync";
import { openApiDocument } from "./openapi/openApi";
import {
  createDocumentCreateRequest,
  createDocumentCreateResponse,
  createDocumentLinkSetMutationRequest,
  createDocumentLinkSetMutationResponse,
  createDocumentPurgeProofResponse,
  createDocumentPurgeRequest,
  createDocumentPurgeResponse,
} from "./openapi/openApiTestFixtures";
import {
  expectStringPathParam,
  sessionFailureResponses,
} from "./operationContract.testUtils";

const failureStatuses = [400, 401, 402, 403, 404, 409, 500, 503];
const failureResponses = sessionFailureResponses(failureStatuses, {
  404: DocumentMutationFailureResponseSchema,
  409: DocumentMutationFailureResponseSchema,
});
const purgeFailureResponses = {
  ...failureResponses,
  503: PrincipalHistoryPreparationFailureResponseSchema,
};

test("document mutation operations own their complete wire metadata", () => {
  expect(createDocumentOperation).toMatchObject({
    auth: "session",
    failureResponses,
    failureStatuses,
    id: "documents.create",
    method: "POST",
    path: "/documents",
  });
  for (const operation of [linkDocumentOperation, unlinkDocumentOperation]) {
    expect(operation).toMatchObject({
      auth: "session",
      failureResponses,
      failureStatuses,
      method: "POST",
      runtimeRefinements: [
        documentLinkSetPathRefinement,
        ...transparencyProofOperationRefinements,
      ],
    });
  }
  expect(purgeDocumentOperation).toMatchObject({
    auth: "session",
    failureResponses: purgeFailureResponses,
    failureStatuses,
    id: "documents.purge",
    method: "POST",
    path: "/documents/{documentId}/purge",
  });
  expect(getDocumentPurgeProofOperation).toMatchObject({
    auth: "session",
    failureResponses: purgeFailureResponses,
    failureStatuses,
    id: "documents.purgeProof",
    method: "GET",
    path: "/documents/{documentId}/purge",
  });
});

test("document mutation guards derive from canonical schemas", () => {
  expectSchemaPreservesIdentity(
    DocumentCreateRequestSchema,
    createDocumentCreateRequest(),
    isCreateDocumentOperationRequest,
  );
  const createResponse = createDocumentCreateResponse();
  expect(DocumentCreateResponseSchema.safeParse(createResponse).success).toBe(
    true,
  );
  expect(isCreateDocumentOperationResponse(createResponse)).toBe(true);

  expectSchemaPreservesIdentity(
    DocumentLinkSetMutationRequestSchema,
    createDocumentLinkSetMutationRequest(),
    isDocumentLinkSetMutationOperationRequest,
  );
  const linkResponse = createDocumentLinkSetMutationResponse();
  expect(
    DocumentLinkSetMutationResponseSchema.safeParse(linkResponse).success,
  ).toBe(true);
  expect(isDocumentLinkSetMutationOperationResponse(linkResponse)).toBe(true);

  const purgeResponse = createDocumentPurgeResponse();
  expect(DocumentPurgeResponseSchema.safeParse(purgeResponse).success).toBe(
    true,
  );
  const purgeRequest = createDocumentPurgeRequest();
  expect(DocumentPurgeRequestSchema.safeParse(purgeRequest).success).toBe(true);
  expect(isPurgeDocumentOperationRequest(purgeRequest)).toBe(true);
  expect(isPurgeDocumentOperationResponse(purgeResponse)).toBe(true);
  const purgeProof = createDocumentPurgeProofResponse();
  expect(DocumentPurgeProofResponseSchema.safeParse(purgeProof).success).toBe(
    true,
  );
  expect(isGetDocumentPurgeProofOperationResponse(purgeProof)).toBe(true);
});

test("document mutation path parameters preserve string compatibility", () => {
  expect(DocumentMutationPathParamsSchema).toBe(DocumentSyncPathParamsSchema);
  expectStringPathParam(
    DocumentMutationPathParamsSchema,
    "documentId",
    "legacy-document-id",
  );
});

test("OpenAPI declares the link-set runtime-only invariant", () => {
  for (const operation of [
    openApiDocument.paths["/documents/{documentId}/link"]?.post,
    openApiDocument.paths["/documents/{documentId}/unlink"]?.post,
  ]) {
    expect(operation?.["x-tearleads-runtime-refinements"]).toEqual([
      documentLinkSetPathRefinement,
      ...transparencyProofOperationRefinements,
    ]);
  }
});
