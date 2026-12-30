import { z } from "zod";
import { documentCreateSeedRefinement } from "../documentCreateSeedRefinements";
import { documentLinkSetPathRefinement } from "../documentSyncRefinements";
import { registerJsonSchemaFragment } from "../jsonSchema";
import {
  DocumentCreateRequestSchema,
  DocumentLinkSetMutationRequestSchema,
  DocumentPurgeRequestSchema,
  isDocumentCreateRequest,
  isDocumentLinkSetMutationRequest,
  isDocumentPurgeRequest,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
} from "../request";
import {
  DocumentCreateResponseSchema,
  DocumentLinkSetMutationResponseSchema,
  DocumentMutationFailureResponseSchema,
  DocumentPurgeProofResponseSchema,
  DocumentPurgeResponseSchema,
  isDocumentCreateResponse,
  isDocumentLinkSetMutationResponse,
  isDocumentPurgeProofResponse,
  isDocumentPurgeResponse,
} from "../response";
import {
  PrincipalHistoryPreparationFailureResponseSchema,
  PrincipalHistoryPreparationResponseSchema,
  principalHistoryRollbackRefinement,
} from "../response/principalHistoryPreparation";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "./definition";
import { DocumentSyncPathParamsSchema } from "./documentSync";

const EmptyDocumentMutationPathParamsSchema = z.strictObject({});

export const DocumentMutationPathParamsSchema = DocumentSyncPathParamsSchema;

export type DocumentMutationPathParams = z.infer<
  typeof DocumentMutationPathParamsSchema
>;

const checkpointManifestHashQuerySchema = registerJsonSchemaFragment(
  z.string().min(1).max(6_500),
  { maxLength: 6_500, minLength: 1, type: "string" },
);

export const DocumentPurgeProofQuerySchema = z.strictObject({
  documentCheckpointManifestHash: checkpointManifestHashQuerySchema.optional(),
});

export type DocumentPurgeProofQuery = z.infer<
  typeof DocumentPurgeProofQuerySchema
>;

const documentMutationFailures = operationFailures(
  [400, 401, 402, 403, 404, 409, 500, 503],
  {
    404: DocumentMutationFailureResponseSchema,
    409: DocumentMutationFailureResponseSchema,
  },
);

export const createDocumentOperation = defineJsonOperation({
  auth: "session",
  body: DocumentCreateRequestSchema,
  ...documentMutationFailures,
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "documents.create",
  summary: "Create a document",
  description:
    "Creates a document from a signed document access event, its document link-set manifest, and its content-key bundle, optionally committing the document's first encrypted update in the same transaction. Requires write access to the target container through an authorizing container path. A retry of a create that already committed returns 409 `document_manifest_already_exists`, which lets the client adopt it. An id an organization billing purge freed is reserved for that organization's owner, and another user's create of it returns an uncoded 409 the client must not adopt. A 503 response may follow a committed create when post-commit transparency proof assembly is unavailable; recover by querying document writer projections or retrying to observe `document_manifest_already_exists`.",
  method: "POST",
  params: EmptyDocumentMutationPathParamsSchema,
  path: "/documents",
  responses: { 200: DocumentCreateResponseSchema },
  runtimeRefinements: [
    documentCreateSeedRefinement,
    ...transparencyProofOperationRefinements,
  ],
});

function defineDocumentLinkSetMutationOperation<
  const Id extends string,
  const Path extends `/${string}`,
>(input: {
  readonly id: Id;
  readonly path: Path;
  readonly summary: string;
  readonly description: string;
}) {
  return defineJsonOperation({
    auth: "session",
    body: DocumentLinkSetMutationRequestSchema,
    ...documentMutationFailures,
    headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
    id: input.id,
    summary: input.summary,
    description: input.description,
    method: "POST",
    params: DocumentMutationPathParamsSchema,
    path: input.path,
    responses: { 200: DocumentLinkSetMutationResponseSchema },
    runtimeRefinements: [
      documentLinkSetPathRefinement,
      ...transparencyProofOperationRefinements,
    ],
  });
}

export const linkDocumentOperation = defineDocumentLinkSetMutationOperation({
  id: "documents.link",
  summary: "Link a document to a container",
  description:
    "Links a document into another container through a signed `document.link` event, advancing its document link-set manifest and rewrapping the content keys of its attached blobs for the new container. Requires write access through the target and authorizing container paths. Stale heads or incomplete rewraps return 409 without changing the document. A 503 response may follow a committed link when post-commit transparency proof assembly is unavailable; because resending the same signed mutation then cites a stale head (409), recover by refetching the document writer projection.",
  path: "/documents/{documentId}/link",
});

export const unlinkDocumentOperation = defineDocumentLinkSetMutationOperation({
  id: "documents.unlink",
  summary: "Unlink a document from a container",
  description:
    "Removes a container from a document's link set through a signed `document.unlink` event and rotates the document content key. Requires write access; stale heads or incomplete rewraps return 409. A 503 response may follow a committed unlink when post-commit transparency proof assembly is unavailable; because resending the same signed mutation then cites a stale head (409), recover by refetching the document writer projection.",
  path: "/documents/{documentId}/unlink",
});

const documentPurgeFailures = operationFailures(
  [400, 401, 402, 403, 404, 409, 500, 503],
  {
    404: DocumentMutationFailureResponseSchema,
    409: DocumentMutationFailureResponseSchema,
    503: PrincipalHistoryPreparationFailureResponseSchema,
  },
);

const preparationResponseDescriptions = {
  202: "The attempted operation rolled back. Retry the identical request to continue verification preparation.",
} as const;

export const purgeDocumentOperation = defineJsonOperation({
  auth: "session",
  body: DocumentPurgeRequestSchema,
  ...documentPurgeFailures,
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "documents.purge",
  summary: "Purge a document",
  description:
    "Permanently removes a document through a signed `document.purge` event that cites its exact current authorizing container path. Requires admin access on the sole linked container and a document that is not a container's metadata document. The server keeps the signed proof, and blobs only this document referenced enter the attachment-retention grace period; a 202 asks the client to retry the identical request after policy history is prepared. A 503 response without `committed: false` may follow a committed purge when post-commit transparency proof assembly is unavailable; recover by fetching the retained proof via `GET /documents/{documentId}/purge`.",
  method: "POST",
  params: DocumentMutationPathParamsSchema,
  path: "/documents/{documentId}/purge",
  responseDescriptions: preparationResponseDescriptions,
  responses: {
    200: DocumentPurgeResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: [
    principalHistoryRollbackRefinement,
    ...transparencyProofOperationRefinements,
  ],
});

export const getDocumentPurgeProofOperation = defineJsonOperation({
  auth: "session",
  ...documentPurgeFailures,
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "documents.purgeProof",
  summary: "Get a document purge proof",
  description:
    "Returns the retained signed proof that a document was purged, so a device can verify the deletion before removing its local copy. Only callers who were authorized through the purge-time container path are served it; a 202 asks the client to retry the identical request after policy history is prepared.",
  method: "GET",
  params: DocumentMutationPathParamsSchema,
  path: "/documents/{documentId}/purge",
  query: DocumentPurgeProofQuerySchema,
  responseDescriptions: preparationResponseDescriptions,
  responses: {
    200: DocumentPurgeProofResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: [
    principalHistoryRollbackRefinement,
    ...transparencyProofOperationRefinements,
  ],
});

export const isCreateDocumentOperationRequest = isDocumentCreateRequest;
export const isCreateDocumentOperationResponse = isDocumentCreateResponse;
export const isDocumentLinkSetMutationOperationRequest =
  isDocumentLinkSetMutationRequest;
export const isDocumentLinkSetMutationOperationResponse =
  isDocumentLinkSetMutationResponse;
export const isPurgeDocumentOperationRequest = isDocumentPurgeRequest;
export const isPurgeDocumentOperationResponse = isDocumentPurgeResponse;
export const isGetDocumentPurgeProofOperationResponse =
  isDocumentPurgeProofResponse;
