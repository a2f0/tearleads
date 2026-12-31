import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import { OptionalKnownTransparencyCheckpointsHeadersSchema } from "../request";
import {
  type ListRecoverableDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponseSchema,
} from "../response";
import {
  loosePlainObject,
  nonEmptyStringSchema,
  uuidStringSchema,
} from "../schema";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import { DocumentAttachmentsPathParamsSchema } from "./blobs/attachments";
import { blobBytesOperationCommon } from "./blobs/blobBytes";
import { BlobDownloadResponseSchema } from "./blobs/blobDownloads";
import {
  defineHttpOperation,
  defineJsonOperation,
  operationFailures,
} from "./definition";

export const MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE = 100;

const DIGITS_PATTERN = /^\d+$/u;

const recoverableAttachmentsPageLimitSchema = registerJsonSchemaFragment(
  z.union([z.number(), z.string()]).superRefine((value, context) => {
    if (typeof value === "string" && !DIGITS_PATTERN.test(value)) {
      context.addIssue({ code: "custom", message: "Invalid limit" });
      return;
    }
    const parsed = Number(value);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE
    ) {
      context.addIssue({ code: "custom", message: "Invalid limit" });
    }
  }),
  {
    maximum: MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE,
    minimum: 1,
    type: "integer",
  },
);

const recoverableBeforeDetachedAtSchema = registerJsonSchemaFragment(
  z.iso.datetime({ offset: true }),
  {
    format: "date-time",
    type: "string",
  },
);

export function isRecoverableBeforeDetachedAt(value: string): boolean {
  return recoverableBeforeDetachedAtSchema.safeParse(value).success;
}

const ListRecoverableDocumentAttachmentsQuerySchema = loosePlainObject({
  afterBindingId: uuidStringSchema.optional(),
  beforeDetachedAt: recoverableBeforeDetachedAtSchema.optional(),
  limit: recoverableAttachmentsPageLimitSchema.optional(),
  slotId: nonEmptyStringSchema.optional(),
});

export type ListRecoverableDocumentAttachmentsQuery = z.infer<
  typeof ListRecoverableDocumentAttachmentsQuerySchema
>;

export function isListRecoverableDocumentAttachmentsOperationResponse(
  value: unknown,
): value is ListRecoverableDocumentAttachmentsResponse {
  return ListRecoverableDocumentAttachmentsResponseSchema.safeParse(value)
    .success;
}

const RecoverableDocumentAttachmentPathParamsSchema = z.strictObject({
  blobId: uuidStringSchema,
  documentId: z.string(),
});

export const listRecoverableDocumentAttachmentsOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 403, 404, 409, 500, 503]),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "documents.attachments.recoverable.list",
  summary: "List recoverable detached document attachments",
  description:
    "Pages a document's detached attachment bindings whose encrypted blobs remain on the server (during the retention grace period or while referenced elsewhere), newest detachment first, optionally filtered by `slotId` and paginated with `afterBindingId` / `beforeDetachedAt` and `limit` (1-100). Returns each blob's signed binding event, signed write header, key targets, and blob content-key bundle. When transparency logging is active, rows lacking a committed `attachment.bind` or document manifest leaf are omitted (and reported to server failure telemetry) while scanning in 100-row chunks so healthy detached files stay recoverable without short-page truncation (returning `503` if the scan cap is exhausted before any provable row is found or if a leaf is still pending). Requires write access through a linked container path.",
  method: "GET",
  params: DocumentAttachmentsPathParamsSchema,
  path: "/documents/{documentId}/attachments/recoverable",
  query: ListRecoverableDocumentAttachmentsQuerySchema,
  responses: {
    200: ListRecoverableDocumentAttachmentsResponseSchema,
  },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const getRecoverableDocumentAttachmentDownloadOperation =
  defineJsonOperation({
    auth: "session",
    ...operationFailures([400, 401, 403, 404, 409, 500]),
    id: "documents.attachments.recoverable.download.get",
    summary: "Get a recoverable detached attachment download source",
    description:
      "Returns a detached attachment blob's byte length, SHA-256 digest, and where to fetch its encrypted bytes while the blob remains within the retention grace period: a five-minute signed object-store URL, or this API's `/bytes` route when the store cannot sign. Requires write access through a linked container path on the document.",
    method: "GET",
    params: RecoverableDocumentAttachmentPathParamsSchema,
    path: "/documents/{documentId}/attachments/recoverable/{blobId}/download",
    responses: { 200: BlobDownloadResponseSchema },
  });

export const getRecoverableDocumentAttachmentBytesOperation =
  defineHttpOperation({
    ...blobBytesOperationCommon,
    id: "documents.attachments.recoverable.bytes.get",
    summary: "Get recoverable detached attachment bytes",
    description:
      "Streams a detached attachment blob's encrypted bytes for a document while the blob remains within the retention grace period, with its byte length and SHA-256 digest in response headers. Requires write access through a linked container path on the document; returns `409 blob_bytes_missing` when the blob row exists but its object bytes are missing from storage.",
    params: RecoverableDocumentAttachmentPathParamsSchema,
    path: "/documents/{documentId}/attachments/recoverable/{blobId}/bytes",
  });
