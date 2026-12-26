import { test } from "bun:test";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "../request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
  ListDocumentAttachmentsResponse,
  PaymentRequiredErrorResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type BindOperation = operations["blobs.attachmentBindings.bind"];
type BindRequest = BindOperation["requestBody"]["content"]["application/json"];
type BindResponse =
  BindOperation["responses"][200]["content"]["application/json"];
type BindPaymentRequiredResponse =
  BindOperation["responses"][402]["content"]["application/json"];
type DetachOperation = operations["blobs.attachmentBindings.detach"];
type DetachRequest =
  DetachOperation["requestBody"]["content"]["application/json"];
type DetachResponse =
  DetachOperation["responses"][200]["content"]["application/json"];
type ListOperation = operations["documents.attachments.list"];
type ListResponse =
  ListOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match attachment contracts", () => {
  assertType<
    IsEqual<paths["/blobs/{blobId}/attachment-bindings"]["post"], BindOperation>
  >();
  assertType<
    IsAssignable<BindOperation["parameters"]["path"], { blobId: string }>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<BindRequest>,
      NormalizeWireType<BlobAttachmentBindRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<BindResponse>,
      NormalizeWireType<BlobAttachmentBindResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<BindPaymentRequiredResponse>,
      NormalizeWireType<PaymentRequiredErrorResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/blobs/{blobId}/attachment-bindings/{bindingId}/detach"]["post"],
      DetachOperation
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<DetachRequest>,
      NormalizeWireType<BlobAttachmentDetachRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<DetachResponse>,
      NormalizeWireType<BlobAttachmentDetachResponse>
    >
  >();
  assertType<
    IsEqual<paths["/documents/{documentId}/attachments"]["get"], ListOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<ListResponse>,
      NormalizeWireType<ListDocumentAttachmentsResponse>
    >
  >();
});
