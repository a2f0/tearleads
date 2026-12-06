import { expect, test } from "bun:test";
import {
  BlobAttachmentBindRequestSchema,
  BlobAttachmentDetachRequestSchema,
} from "../request";
import {
  BlobAttachmentBindResponseSchema,
  BlobAttachmentDetachResponseSchema,
  BlobMutationFailureResponseSchema,
  ErrorResponseSchema,
  ListDocumentAttachmentsResponseSchema,
  PaymentRequiredErrorResponseSchema,
  SessionFailureResponseSchema,
} from "../response";
import {
  BlobAttachmentBindingPathParamsSchema,
  BlobAttachmentPathParamsSchema,
  bindBlobAttachmentOperation,
  DocumentAttachmentsPathParamsSchema,
  detachBlobAttachmentOperation,
  listDocumentAttachmentsOperation,
} from "./attachments";
import { operationRequestPath, operationRoutePath } from "./definition";
import { openApiDocument } from "./openApi";

test("attachment operations own their shared HTTP contracts", () => {
  expect(bindBlobAttachmentOperation).toMatchObject({
    auth: "session",
    body: BlobAttachmentBindRequestSchema,
    failureStatuses: [400, 401, 402, 403, 404, 409, 500, 503],
    id: "blobs.attachmentBindings.bind",
    method: "POST",
    params: BlobAttachmentPathParamsSchema,
    responses: { 200: BlobAttachmentBindResponseSchema },
  });
  expect(detachBlobAttachmentOperation).toMatchObject({
    auth: "session",
    body: BlobAttachmentDetachRequestSchema,
    failureStatuses: [400, 401, 402, 403, 404, 409, 500, 503],
    id: "blobs.attachmentBindings.detach",
    method: "POST",
    params: BlobAttachmentBindingPathParamsSchema,
    responses: { 200: BlobAttachmentDetachResponseSchema },
  });
  expect(listDocumentAttachmentsOperation).toMatchObject({
    auth: "session",
    failureStatuses: [400, 401, 403, 404, 409, 500, 503],
    id: "documents.attachments.list",
    method: "GET",
    params: DocumentAttachmentsPathParamsSchema,
    responses: { 200: ListDocumentAttachmentsResponseSchema },
  });

  const mutationFailures = {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    402: PaymentRequiredErrorResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    // Bind/detach share the container path resolver and the document version
    // precondition, so their 409 carries the coded `container_unavailable` or
    // `attachment_document_changed` envelope (#2278 #4).
    409: BlobMutationFailureResponseSchema,
    500: ErrorResponseSchema,
    503: ErrorResponseSchema,
  };
  expect(bindBlobAttachmentOperation.failureResponses).toEqual(
    mutationFailures,
  );
  expect(detachBlobAttachmentOperation.failureResponses).toEqual(
    mutationFailures,
  );
  expect(listDocumentAttachmentsOperation.failureResponses).toEqual({
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
    503: ErrorResponseSchema,
  });
});

test("attachment route and request paths derive from shared operations", () => {
  expect(operationRoutePath(bindBlobAttachmentOperation)).toBe(
    "/blobs/:blobId/attachment-bindings",
  );
  expect(
    operationRequestPath(bindBlobAttachmentOperation, { blobId: "blob/1" }),
  ).toBe("/blobs/blob%2F1/attachment-bindings");
  expect(operationRoutePath(detachBlobAttachmentOperation)).toBe(
    "/blobs/:blobId/attachment-bindings/:bindingId/detach",
  );
  expect(
    operationRequestPath(detachBlobAttachmentOperation, {
      bindingId: "binding/1",
      blobId: "blob/1",
    }),
  ).toBe("/blobs/blob%2F1/attachment-bindings/binding%2F1/detach");
  expect(operationRoutePath(listDocumentAttachmentsOperation)).toBe(
    "/documents/:documentId/attachments",
  );
  expect(
    operationRequestPath(listDocumentAttachmentsOperation, {
      documentId: "document/1",
    }),
  ).toBe("/documents/document%2F1/attachments");
});

test("attachment OpenAPI documents shared inputs and responses", () => {
  const bind =
    openApiDocument.paths["/blobs/{blobId}/attachment-bindings"]?.post;
  const detach =
    openApiDocument.paths[
      "/blobs/{blobId}/attachment-bindings/{bindingId}/detach"
    ]?.post;
  const list =
    openApiDocument.paths["/documents/{documentId}/attachments"]?.get;
  if (
    bind?.requestBody === undefined ||
    detach?.requestBody === undefined ||
    list === undefined
  ) {
    throw new Error("Attachment OpenAPI operations are missing");
  }

  expect(bind.operationId).toBe("blobs.attachmentBindings.bind");
  expect(bind.parameters[0]).toMatchObject({ name: "blobId" });
  expect(bind.requestBody.content["application/json"]?.schema.required).toEqual(
    [
      "authorizingContainerPathRefs",
      "body",
      "contentKeyBundle",
      "documentVersionVector",
      "event",
    ],
  );
  expect(Object.keys(bind.responses)).toEqual([
    "200",
    "400",
    "401",
    "402",
    "403",
    "404",
    "409",
    "500",
    "503",
  ]);
  expect(detach.operationId).toBe("blobs.attachmentBindings.detach");
  expect(
    detach.requestBody.content["application/json"]?.schema.required,
  ).toEqual([
    "authorizingContainerPathRefs",
    "body",
    "documentVersionVector",
    "event",
  ]);
  expect(
    detach.parameters.map((parameter) => Reflect.get(parameter, "name")),
  ).toEqual(["blobId", "bindingId"]);
  expect(list.operationId).toBe("documents.attachments.list");
  expect(list.parameters[0]).toMatchObject({ name: "documentId" });
  expect(list.security).toEqual([{ bearerAuth: [] }]);
});

test("a bind or detach failure names a stale access state or a newer document", () => {
  expect(
    BlobMutationFailureResponseSchema.parse({
      code: "attachment_access_state_stale",
      error: "authorizingContainerPathRefs[0][0] is stale",
    }).code,
  ).toBe("attachment_access_state_stale");
  expect(
    BlobMutationFailureResponseSchema.parse({
      code: "attachment_document_changed",
      error: "Document changed after the attachment slot was checked",
    }).code,
  ).toBe("attachment_document_changed");
  expect(() =>
    BlobMutationFailureResponseSchema.parse({
      code: "document_changed",
      error: "Document changed",
    }),
  ).toThrow();
});
