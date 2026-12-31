import { test } from "bun:test";
import type { InitiateMultipartBlobStageRequest } from "../../request";
import type {
  InitiateMultipartBlobStageResponse,
  MultipartBlobStageStatusResponse,
} from "../../response";
import type {
  MultipartBlobPartUploadRequest,
  MultipartBlobPartUploadResponse,
} from "../blobs/multipartPartUploads";
import type { paths } from "../generatedOpenApi";
import {
  assertType,
  assertTypes,
  type IsEqual,
  type PathRequestResponseWireEqual,
  type PathResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match part upload authorization", () => {
  assertType<
    PathRequestResponseWireEqual<
      "/blobs/stages/multipart/{stageId}/parts/{partNumber}/upload",
      "post",
      "blobs.multipartStages.parts.authorize",
      MultipartBlobPartUploadRequest,
      MultipartBlobPartUploadResponse
    >
  >();
});

test("generated OpenAPI types match multipart control contracts", () => {
  assertTypes<
    [
      PathRequestResponseWireEqual<
        "/blobs/stages/multipart",
        "post",
        "blobs.multipartStages.initiate",
        InitiateMultipartBlobStageRequest,
        InitiateMultipartBlobStageResponse
      >,
      PathResponseWireEqual<
        "/blobs/stages/multipart/{stageId}",
        "get",
        "blobs.multipartStages.get",
        MultipartBlobStageStatusResponse
      >,
      // Binding the attachment completes the stage, so no completion route exists.
      IsEqual<
        "/blobs/stages/multipart/{stageId}/complete" extends keyof paths
          ? true
          : false,
        false
      >,
    ]
  >();
});
