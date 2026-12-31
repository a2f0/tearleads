import { expect, test } from "bun:test";
import {
  BlobAttachmentBindRequestSchema,
  BlobAttachmentDetachRequestSchema,
} from "../../request";
import {
  BlobAttachmentBindResponseSchema,
  BlobAttachmentDetachResponseSchema,
  BlobMutationFailureResponseSchema,
  ListDocumentAttachmentsResponseSchema,
} from "../../response";
import { operationRequestPath, operationRoutePath } from "../definition";
import {
  expectSessionContracts,
  requireOpenApiOperation,
} from "../operationContract.testUtils";
import {
  BlobAttachmentBindingPathParamsSchema,
  BlobAttachmentPathParamsSchema,
  bindBlobAttachmentOperation,
  DocumentAttachmentsPathParamsSchema,
  detachBlobAttachmentOperation,
  listDocumentAttachmentsOperation,
} from "./attachments";

test("attachment operations own their shared HTTP contracts", () => {
  const mutationFailureStatuses = [400, 401, 402, 403, 404, 409, 500, 503];
  // Bind/detach share the container path resolver and the document version
  // precondition, so their 409 carries the coded `container_unavailable` or
  // `attachment_document_changed` envelope (#2278 #4).
  const mutationFailureOverrides = { 409: BlobMutationFailureResponseSchema };

  expectSessionContracts([
    [
      bindBlobAttachmentOperation,
      "blobs.attachmentBindings.bind",
      "POST",
      mutationFailureStatuses,
      {
        body: BlobAttachmentBindRequestSchema,
        params: BlobAttachmentPathParamsSchema,
        responses: { 200: BlobAttachmentBindResponseSchema },
      },
      mutationFailureOverrides,
    ],
    [
      detachBlobAttachmentOperation,
      "blobs.attachmentBindings.detach",
      "POST",
      mutationFailureStatuses,
      {
        body: BlobAttachmentDetachRequestSchema,
        params: BlobAttachmentBindingPathParamsSchema,
        responses: { 200: BlobAttachmentDetachResponseSchema },
      },
      mutationFailureOverrides,
    ],
    [
      listDocumentAttachmentsOperation,
      "documents.attachments.list",
      "GET",
      [400, 401, 403, 404, 409, 500, 503],
      {
        params: DocumentAttachmentsPathParamsSchema,
        responses: { 200: ListDocumentAttachmentsResponseSchema },
      },
    ],
  ]);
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
  const bind = requireOpenApiOperation(
    "/blobs/{blobId}/attachment-bindings",
    "post",
  );
  const detach = requireOpenApiOperation(
    "/blobs/{blobId}/attachment-bindings/{bindingId}/detach",
    "post",
  );
  const list = requireOpenApiOperation(
    "/documents/{documentId}/attachments",
    "get",
  );

  expect(bind.operationId).toBe("blobs.attachmentBindings.bind");
  expect(bind.parameters[0]).toMatchObject({ name: "blobId" });
  expect(
    bind.requestBody?.content["application/json"]?.schema.required,
  ).toEqual([
    "authorizingContainerPathRefs",
    "body",
    "contentKeyBundle",
    "documentVersionVector",
    "event",
  ]);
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
    detach.requestBody?.content["application/json"]?.schema.required,
  ).toEqual([
    "authorizingContainerPathRefs",
    "body",
    "documentVersionVector",
    "event",
  ]);
  expect(
    detach.parameters.map((parameter) => Reflect.get(parameter, "name")),
  ).toEqual(["blobId", "bindingId", "x-tearleads-known-checkpoints"]);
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
