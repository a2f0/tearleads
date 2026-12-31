import { test } from "bun:test";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentPurgeRequest,
} from "../../request";
import type {
  DocumentCreateResponse,
  DocumentLinkSetMutationResponse,
  DocumentPurgeProofResponse,
  DocumentPurgeResponse,
} from "../../response";
import {
  assertTypes,
  type PathOperationMatches,
  type PathRequestResponseWireAssignable,
  type ResponseWireAssignable,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match document mutation contracts", () => {
  assertTypes<
    [
      PathRequestResponseWireAssignable<
        "/documents",
        "post",
        "documents.create",
        DocumentCreateRequest,
        DocumentCreateResponse
      >,
      PathRequestResponseWireAssignable<
        "/documents/{documentId}/link",
        "post",
        "documents.link",
        DocumentLinkSetMutationRequest,
        DocumentLinkSetMutationResponse
      >,
      PathOperationMatches<
        "/documents/{documentId}/unlink",
        "post",
        "documents.unlink"
      >,
      PathRequestResponseWireAssignable<
        "/documents/{documentId}/purge",
        "post",
        "documents.purge",
        DocumentPurgeRequest,
        DocumentPurgeResponse
      >,
      PathOperationMatches<
        "/documents/{documentId}/purge",
        "get",
        "documents.purgeProof"
      >,
      ResponseWireAssignable<
        "documents.purgeProof",
        DocumentPurgeProofResponse
      >,
    ]
  >();
});
