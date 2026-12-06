import { z } from "zod";
import {
  documentDekLogResponseRuntimeRefinements,
  documentPullQueryRuntimeRefinements,
  documentSyncRequestRuntimeRefinements,
  documentSyncResponseRuntimeRefinements,
} from "../documentSyncRefinements";
import { registerJsonSchemaFragment } from "../jsonSchema";
import {
  DocumentSyncRequestSchema,
  isDocumentSyncRequest,
} from "../request/document";
import {
  isQueryDocumentPullsRequest,
  QueryDocumentPullsRequestSchema,
} from "../request/documentPullQuery";
import { SessionFailureResponseSchema } from "../response/auth/sessionFailure";
import {
  DocumentDekLogResponseSchema,
  DocumentSyncResponseSchema,
  isDocumentDekLogResponse,
  isDocumentSyncResponse,
} from "../response/documentMutation";
import {
  isQueryDocumentPullsResponse,
  QueryDocumentPullsResponseSchema,
} from "../response/documentPullQuery";
import {
  DocumentNotFoundErrorResponseSchema,
  DocumentSyncBadRequestErrorResponseSchema,
  DocumentSyncErrorResponseSchema,
} from "../response/documentSyncError";
import { ErrorResponseSchema } from "../response/error";
import { PaymentRequiredErrorResponseSchema } from "../response/organizationBilling";
import { loosePlainObject } from "../schema";
import { MAX_DOCUMENT_CONTENT_KEY_EPOCH } from "../util/documentContentKeyWire";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "../util/documentSyncLimits";
import { defineJsonOperation } from "./definition";

const DIGITS_PATTERN = /^\d+$/u;

function documentDekLogEpochQuerySchema() {
  return registerJsonSchemaFragment(
    z.union([z.number(), z.string()]).refine((value) => {
      if (typeof value === "string" && !DIGITS_PATTERN.test(value))
        return false;
      const parsed = Number(value);
      return (
        Number.isSafeInteger(parsed) &&
        parsed > 0 &&
        parsed <= MAX_DOCUMENT_CONTENT_KEY_EPOCH
      );
    }, "Invalid content key epoch"),
    {
      maximum: MAX_DOCUMENT_CONTENT_KEY_EPOCH,
      minimum: 1,
      type: "integer",
    },
  );
}

export const DocumentSyncPathParamsSchema = z.strictObject({
  documentId: z.string(),
});

export type DocumentSyncPathParams = z.infer<
  typeof DocumentSyncPathParamsSchema
>;

export const DocumentDekLogQuerySchema = loosePlainObject({
  afterKeyEpoch: documentDekLogEpochQuerySchema().optional(),
  keyringForEpoch: documentDekLogEpochQuerySchema().optional(),
});

export type DocumentDekLogQuery = z.infer<typeof DocumentDekLogQuerySchema>;

export const documentSyncOperation = defineJsonOperation({
  auth: "session",
  body: DocumentSyncRequestSchema,
  failureResponses: {
    400: DocumentSyncBadRequestErrorResponseSchema,
    401: SessionFailureResponseSchema,
    402: PaymentRequiredErrorResponseSchema,
    403: ErrorResponseSchema,
    404: DocumentNotFoundErrorResponseSchema,
    409: DocumentSyncErrorResponseSchema,
    413: ErrorResponseSchema,
    500: ErrorResponseSchema,
    503: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 402, 403, 404, 409, 413, 500, 503],
  id: "documents.sync",
  summary: "Sync encrypted Loro updates",
  description:
    "Uploads encrypted Loro updates with their signed write headers and returns the updates the client is missing from its version vector, one bounded page at a time with a continuation cursor. Writing requires write access through an authorizing container path; reading requires read access. A retried update id is accepted only when its ciphertext and header are identical; 409 responses carry a code that tells the client whether to replan, regenerate, recover, or stop, and 413 means the request is too large.",
  method: "POST",
  params: DocumentSyncPathParamsSchema,
  path: "/documents/{documentId}/sync",
  responseDescriptions: {
    413: `Serialized document sync requests are limited to ${MAX_DOCUMENT_SYNC_REQUEST_BYTES} bytes`,
  },
  responses: {
    200: DocumentSyncResponseSchema,
  },
  runtimeRefinements: [
    ...documentSyncRequestRuntimeRefinements,
    ...documentSyncResponseRuntimeRefinements,
  ],
});

export const queryDocumentPullsOperation = defineJsonOperation({
  auth: "session",
  body: QueryDocumentPullsRequestSchema,
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    413: ErrorResponseSchema,
    500: ErrorResponseSchema,
    503: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 413, 500, 503],
  id: "documents.pulls.query",
  summary: "Query read-only document pulls in batch",
  description:
    "Returns bounded read-only paginated Loro update pull pages for up to 32 unique documents in one database snapshot, sharing container path access checks, current-epoch KEK resolution, and commit LSN evaluation. Per-document existence, access, billing, or sync-state conflicts report per item while sibling documents still resolve; replica lag returns 503 for the batch, and 413 means the serialized request exceeds the document sync byte limit.",
  method: "POST",
  params: z.strictObject({}),
  path: "/documents/pulls/query",
  responseDescriptions: {
    413: `Serialized document pull batch requests are limited to ${MAX_DOCUMENT_SYNC_REQUEST_BYTES} bytes`,
  },
  responses: {
    200: QueryDocumentPullsResponseSchema,
  },
  runtimeRefinements: documentPullQueryRuntimeRefinements,
});

export const getDocumentDekLogOperation = defineJsonOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: DocumentNotFoundErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 409, 500],
  id: "documents.dekLog.get",
  summary: "Page a document's DEK rotation log",
  description:
    "Pages a document's append-only content-key (DEK) rotation log: every epoch with its signed content-key bundle, write-once predecessor bridge, and retained container wraps filtered to the caller's authorizing containers, plus the sealed DEK keyring of one epoch named by `keyringForEpoch`. Clients use it as the wrap-backstop recovery path when a sealed DEK keyring or predecessor bridge is damaged.",
  method: "GET",
  params: DocumentSyncPathParamsSchema,
  path: "/documents/{documentId}/dek-log",
  query: DocumentDekLogQuerySchema,
  responses: { 200: DocumentDekLogResponseSchema },
  runtimeRefinements: documentDekLogResponseRuntimeRefinements,
});

export const isDocumentSyncOperationRequest = isDocumentSyncRequest;

export const isDocumentSyncOperationResponse = isDocumentSyncResponse;

export const isGetDocumentDekLogOperationResponse = isDocumentDekLogResponse;

export const isQueryDocumentPullsOperationRequest = isQueryDocumentPullsRequest;

export const isQueryDocumentPullsOperationResponse =
  isQueryDocumentPullsResponse;
