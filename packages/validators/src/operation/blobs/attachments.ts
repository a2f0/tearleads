import { z } from "zod";
import { attachmentBindDocumentSyncRefinement } from "../../documentCreateSeedRefinements";
import { documentSyncRequestRuntimeRefinements } from "../../documentSyncRefinements";
import {
  BlobAttachmentBindRequestSchema,
  BlobAttachmentDetachRequestSchema,
  isBlobAttachmentBindRequest,
  isBlobAttachmentDetachRequest,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
} from "../../request";
import {
  BlobAttachmentBindResponseSchema,
  BlobAttachmentDetachResponseSchema,
  BlobMutationFailureResponseSchema,
  isBlobAttachmentBindResponse,
  isBlobAttachmentDetachResponse,
  isListDocumentAttachmentsResponse,
  ListDocumentAttachmentsResponseSchema,
} from "../../response";
import { transparencyProofOperationRefinements } from "../../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "../definition";

export const BlobAttachmentPathParamsSchema = z.strictObject({
  blobId: z.string(),
});

export const BlobAttachmentBindingPathParamsSchema = z.strictObject({
  bindingId: z.string(),
  blobId: z.string(),
});

export const DocumentAttachmentsPathParamsSchema = z.strictObject({
  documentId: z.string(),
});

export type BlobAttachmentPathParams = z.infer<
  typeof BlobAttachmentPathParamsSchema
>;
export type BlobAttachmentBindingPathParams = z.infer<
  typeof BlobAttachmentBindingPathParamsSchema
>;
export type DocumentAttachmentsPathParams = z.infer<
  typeof DocumentAttachmentsPathParamsSchema
>;

export const bindBlobAttachmentOperation = defineJsonOperation({
  auth: "session",
  body: BlobAttachmentBindRequestSchema,
  ...operationFailures([400, 401, 402, 403, 404, 409, 500, 503], {
    409: BlobMutationFailureResponseSchema,
  }),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "blobs.attachmentBindings.bind",
  summary: "Bind or replace a blob attachment",
  description:
    "Attaches an encrypted blob to an attachment slot in a document, or replaces the slot's current binding, through a signed `attachment.bind` event. When it names a blob stage, the server assembles and verifies the staged upload and promotes it to committed blob storage; this is the only way to complete an upload. Requires write access through an authorizing container path; a stale container manifest, document manifest, or blob KEK target set returns `409 attachment_access_state_stale` while keeping any completed stage intact for a replanned retry, a newer committed document returns `409 attachment_document_changed`, another stale binding returns 409, and an organization without active billing returns 402. A 503 response may follow a committed bind when post-commit transparency proof assembly is unavailable; recover by listing `GET /documents/{documentId}/attachments`.",
  method: "POST",
  params: BlobAttachmentPathParamsSchema,
  path: "/blobs/{blobId}/attachment-bindings",
  responses: {
    200: BlobAttachmentBindResponseSchema,
  },
  runtimeRefinements: [
    attachmentBindDocumentSyncRefinement,
    ...documentSyncRequestRuntimeRefinements,
    ...transparencyProofOperationRefinements,
  ],
});

export const detachBlobAttachmentOperation = defineJsonOperation({
  auth: "session",
  body: BlobAttachmentDetachRequestSchema,
  ...operationFailures([400, 401, 402, 403, 404, 409, 500, 503], {
    409: BlobMutationFailureResponseSchema,
  }),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "blobs.attachmentBindings.detach",
  summary: "Detach a blob attachment",
  description:
    "Removes an active attachment binding from its document slot through a signed `attachment.detach` event. Requires write access through an authorizing container path; a stale container or document manifest head returns `409 attachment_access_state_stale`. The detach carries the document version the client read when it found the slot removed; a document holding a committed op that version lacks, or a binding bound at a version holding such an op, returns `409 attachment_document_changed`. A blob left with no active binding is kept for the attachment-retention grace period before garbage collection. A 503 response may follow a committed detach when post-commit transparency proof assembly is unavailable; recover by listing `GET /documents/{documentId}/attachments`.",
  method: "POST",
  params: BlobAttachmentBindingPathParamsSchema,
  path: "/blobs/{blobId}/attachment-bindings/{bindingId}/detach",
  responses: {
    200: BlobAttachmentDetachResponseSchema,
  },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const listDocumentAttachmentsOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 403, 404, 409, 500, 503]),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "documents.attachments.list",
  summary: "List active document attachments",
  description:
    "Lists a document's active attachment bindings with each blob's signed binding event, signed write header, and blob content-key bundle, which clients need to decrypt the blob. Requires read access through a linked container path.",
  method: "GET",
  params: DocumentAttachmentsPathParamsSchema,
  path: "/documents/{documentId}/attachments",
  responses: {
    200: ListDocumentAttachmentsResponseSchema,
  },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const isBindBlobAttachmentOperationRequest = isBlobAttachmentBindRequest;
export const isBindBlobAttachmentOperationResponse =
  isBlobAttachmentBindResponse;
export const isDetachBlobAttachmentOperationRequest =
  isBlobAttachmentDetachRequest;
export const isDetachBlobAttachmentOperationResponse =
  isBlobAttachmentDetachResponse;
export const isListDocumentAttachmentsOperationResponse =
  isListDocumentAttachmentsResponse;
