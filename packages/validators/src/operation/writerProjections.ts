import { z } from "zod";
import { knownManifestsHeaderRefinement } from "../knownManifestsRefinements";
import {
  isQueryContainerWriterProjectionsRequest,
  isQueryDocumentWriterProjectionsRequest,
  QueryContainerWriterProjectionsRequestSchema,
  QueryDocumentWriterProjectionsRequestSchema,
} from "../request";
import {
  ContainerNotFoundErrorResponseSchema,
  ContainerWriterProjectionErrorResponseSchema,
  ContainerWriterProjectionWireResponseSchema,
  DocumentNotFoundErrorResponseSchema,
  DocumentWriterProjectionErrorResponseSchema,
  DocumentWriterProjectionWireResponseSchema,
  ErrorResponseSchema,
  isContainerWriterProjectionWireResponse,
  isDocumentWriterProjectionWireResponse,
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
  QueryContainerWriterProjectionsWireResponseSchema,
  QueryDocumentWriterProjectionsWireResponseSchema,
  SessionFailureResponseSchema,
} from "../response";
import { PrincipalHistoryPreparationResponseSchema } from "../response/principalHistoryPreparation";
import { KnownManifestsHeadersSchema } from "../util/knownManifestWire";
import {
  containerWriterProjectionQueryRuntimeRefinements,
  documentWriterProjectionQueryRuntimeRefinements,
  writerProjectionResponseRuntimeRefinements,
} from "../writerProjectionRefinements";
import { defineJsonOperation } from "./definition";

export const ContainerWriterProjectionPathParamsSchema = z.strictObject({
  containerId: z.string(),
});

export const DocumentWriterProjectionPathParamsSchema = z.strictObject({
  documentId: z.string(),
});

export type ContainerWriterProjectionPathParams = z.infer<
  typeof ContainerWriterProjectionPathParamsSchema
>;
export type DocumentWriterProjectionPathParams = z.infer<
  typeof DocumentWriterProjectionPathParamsSchema
>;

export const getContainerWriterProjectionOperation = defineJsonOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: ContainerNotFoundErrorResponseSchema,
    409: ContainerWriterProjectionErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 409, 500],
  id: "containers.writerProjection.get",
  summary: "Get a container writer projection",
  description:
    "Returns everything a client needs to read and write under a container: the signed manifests on its authorizing container path, each path level's container KEK wraps and keyring, and the key targets. Requires current read access; write authority is checked again when a write commits. A 202 asks the client to retry the identical request after the server prepares policy history, and the `x-known-manifests` header lets a client skip manifests, KEK levels and directory payloads it already holds.",
  method: "GET",
  headers: KnownManifestsHeadersSchema,
  params: ContainerWriterProjectionPathParamsSchema,
  path: "/containers/{containerId}/writer-projection",
  responses: {
    200: ContainerWriterProjectionWireResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: [
    ...writerProjectionResponseRuntimeRefinements,
    knownManifestsHeaderRefinement,
  ],
});

export const getDocumentWriterProjectionOperation = defineJsonOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: DocumentNotFoundErrorResponseSchema,
    409: DocumentWriterProjectionErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 409, 500],
  id: "documents.writerProjection.get",
  summary: "Get a document writer projection",
  description:
    "Returns everything a client needs to read and write a document: its document link-set manifest history, the authorizing container paths with their KEK wraps and keyrings, and the key targets. Requires current read access; write authority is checked again when a write commits. A vanished container is reported as 409, never 404, because 404 here means the document itself was deleted.",
  method: "GET",
  headers: KnownManifestsHeadersSchema,
  params: DocumentWriterProjectionPathParamsSchema,
  path: "/documents/{documentId}/writer-projection",
  responses: {
    200: DocumentWriterProjectionWireResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: [
    ...writerProjectionResponseRuntimeRefinements,
    knownManifestsHeaderRefinement,
  ],
});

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

export const isGetContainerWriterProjectionOperationResponse =
  isContainerWriterProjectionWireResponse;
export const isGetDocumentWriterProjectionOperationResponse =
  isDocumentWriterProjectionWireResponse;
export const isQueryContainerWriterProjectionsOperationRequest =
  isQueryContainerWriterProjectionsRequest;
export const isQueryContainerWriterProjectionsOperationResponse =
  isQueryContainerWriterProjectionsWireResponse;
export const isQueryDocumentWriterProjectionsOperationRequest =
  isQueryDocumentWriterProjectionsRequest;
export const isQueryDocumentWriterProjectionsOperationResponse =
  isQueryDocumentWriterProjectionsWireResponse;
