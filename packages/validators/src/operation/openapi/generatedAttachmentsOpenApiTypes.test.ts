import { test } from "bun:test";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "../../request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
  ListDocumentAttachmentsResponse,
  PaymentRequiredErrorResponse,
} from "../../response";
import {
  assertTypes,
  type IsAssignable,
  type OperationPathParams,
  type PathOperationMatches,
  type RequestWireAssignable,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match attachment contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/blobs/{blobId}/attachment-bindings",
        "post",
        "blobs.attachmentBindings.bind"
      >,
      IsAssignable<
        OperationPathParams<"blobs.attachmentBindings.bind">,
        { blobId: string }
      >,
      RequestWireAssignable<
        "blobs.attachmentBindings.bind",
        BlobAttachmentBindRequest
      >,
      ResponseWireEqual<
        "blobs.attachmentBindings.bind",
        BlobAttachmentBindResponse
      >,
      ResponseWireEqual<
        "blobs.attachmentBindings.bind",
        PaymentRequiredErrorResponse,
        402
      >,
      PathOperationMatches<
        "/blobs/{blobId}/attachment-bindings/{bindingId}/detach",
        "post",
        "blobs.attachmentBindings.detach"
      >,
      RequestWireAssignable<
        "blobs.attachmentBindings.detach",
        BlobAttachmentDetachRequest
      >,
      ResponseWireEqual<
        "blobs.attachmentBindings.detach",
        BlobAttachmentDetachResponse
      >,
      PathOperationMatches<
        "/documents/{documentId}/attachments",
        "get",
        "documents.attachments.list"
      >,
      ResponseWireEqual<
        "documents.attachments.list",
        ListDocumentAttachmentsResponse
      >,
    ]
  >();
});
