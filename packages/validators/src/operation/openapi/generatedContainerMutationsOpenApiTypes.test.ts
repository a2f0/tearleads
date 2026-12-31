import { test } from "bun:test";
import type { ContainerCreateWithMetadataDocumentRequest } from "../../request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerDeleteResponse,
} from "../../response";
import {
  assertTypes,
  type PathOperationMatches,
  type RequestWireAssignable,
  type ResponseWireAssignable,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match container mutation contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/containers/with-metadata-document",
        "post",
        "containers.withMetadataDocument.create"
      >,
      RequestWireAssignable<
        "containers.withMetadataDocument.create",
        ContainerCreateWithMetadataDocumentRequest
      >,
      ResponseWireAssignable<
        "containers.withMetadataDocument.create",
        ContainerCreateWithMetadataDocumentResponse
      >,
      PathOperationMatches<
        "/containers/{containerId}/delete",
        "post",
        "containers.delete"
      >,
      ResponseWireAssignable<"containers.delete", ContainerDeleteResponse>,
      PathOperationMatches<
        "/containers/{containerId}/move",
        "post",
        "containers.move"
      >,
      PathOperationMatches<
        "/containers/{containerId}/rekey",
        "post",
        "containers.rekey"
      >,
      PathOperationMatches<
        "/containers/{containerId}/revoke",
        "post",
        "containers.revoke"
      >,
      PathOperationMatches<
        "/containers/{containerId}/share",
        "post",
        "containers.share"
      >,
    ]
  >();
});
