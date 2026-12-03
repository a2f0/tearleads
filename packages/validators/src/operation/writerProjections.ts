import { z } from "zod";
import {
  isQueryContainerWriterProjectionsRequest,
  isQueryDocumentWriterProjectionsRequest,
  QueryContainerWriterProjectionsRequestSchema,
  QueryDocumentWriterProjectionsRequestSchema,
} from "../request";
import {
  ErrorResponseSchema,
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
  QueryContainerWriterProjectionsWireResponseSchema,
  QueryDocumentWriterProjectionsWireResponseSchema,
  SessionFailureResponseSchema,
} from "../response";
import { PrincipalHistoryPreparationResponseSchema } from "../response/principalHistoryPreparation";
import {
  containerWriterProjectionQueryRuntimeRefinements,
  documentWriterProjectionQueryRuntimeRefinements,
} from "../writerProjectionRefinements";
import { defineJsonOperation } from "./definition";

export const queryContainerWriterProjectionsOperation = defineJsonOperation({
  auth: "session",
  body: QueryContainerWriterProjectionsRequestSchema,
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 500],
  id: "containers.writerProjections.query",
  summary: "Query container writer projections in batch",
  description:
    "Returns writer projections for up to 32 containers in one snapshot, sharing one manifest `bundles` dictionary and per-organization `policyEvidenceByOrganization`. When `includeMetadataDocument: true`, each readable container also includes the writer projection of the metadata document bound in its verified head manifest without re-walking the container path. Body `knownCitations` accepts up to 512 manifest and KEK-level digests and 64 organization directory digests. Per-container access or consistency errors report per item while sibling containers still resolve; a 202 asks the client to retry after policy history preparation.",
  method: "POST",
  params: z.strictObject({}),
  path: "/containers/writer-projections/query",
  responses: {
    200: QueryContainerWriterProjectionsWireResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: containerWriterProjectionQueryRuntimeRefinements,
});

export const queryDocumentWriterProjectionsOperation = defineJsonOperation({
  auth: "session",
  body: QueryDocumentWriterProjectionsRequestSchema,
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 500],
  id: "documents.writerProjections.query",
  summary: "Query document writer projections in batch",
  description:
    "Returns writer projections for up to 32 documents in one snapshot, sharing one manifest `bundles` dictionary and per-organization `policyEvidenceByOrganization`. Body `knownCitations` accepts up to 512 manifest and KEK-level digests and 64 organization directory digests. Per-document access or consistency errors report per item while sibling documents still resolve; a vanished container is reported as 409, never 404, and a 202 asks the client to retry after policy history preparation.",
  method: "POST",
  params: z.strictObject({}),
  path: "/documents/writer-projections/query",
  responses: {
    200: QueryDocumentWriterProjectionsWireResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: documentWriterProjectionQueryRuntimeRefinements,
});

export const isQueryContainerWriterProjectionsOperationRequest =
  isQueryContainerWriterProjectionsRequest;
export const isQueryContainerWriterProjectionsOperationResponse =
  isQueryContainerWriterProjectionsWireResponse;
export const isQueryDocumentWriterProjectionsOperationRequest =
  isQueryDocumentWriterProjectionsRequest;
export const isQueryDocumentWriterProjectionsOperationResponse =
  isQueryDocumentWriterProjectionsWireResponse;
