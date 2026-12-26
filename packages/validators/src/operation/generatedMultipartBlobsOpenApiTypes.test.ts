import { test } from "bun:test";
import type { InitiateMultipartBlobStageRequest } from "../request";
import type {
  InitiateMultipartBlobStageResponse,
  MultipartBlobStageStatusResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import type {
  MultipartBlobPartUploadRequest,
  MultipartBlobPartUploadResponse,
} from "./multipartPartUploads";
import {
  assertType,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type InitiateOperation = operations["blobs.multipartStages.initiate"];
type InitiateRequest =
  InitiateOperation["requestBody"]["content"]["application/json"];
type InitiateResponse =
  InitiateOperation["responses"][200]["content"]["application/json"];
type GetOperation = operations["blobs.multipartStages.get"];
type GetResponse =
  GetOperation["responses"][200]["content"]["application/json"];
type PartUploadOperation = operations["blobs.multipartStages.parts.authorize"];

test("generated OpenAPI types match part upload authorization", () => {
  assertType<
    IsEqual<
      paths["/blobs/stages/multipart/{stageId}/parts/{partNumber}/upload"]["post"],
      PartUploadOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        PartUploadOperation["requestBody"]["content"]["application/json"]
      >,
      NormalizeWireType<MultipartBlobPartUploadRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        PartUploadOperation["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<MultipartBlobPartUploadResponse>
    >
  >();
});

test("generated OpenAPI types match multipart control contracts", () => {
  assertType<
    IsEqual<paths["/blobs/stages/multipart"]["post"], InitiateOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<InitiateRequest>,
      NormalizeWireType<InitiateMultipartBlobStageRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<InitiateResponse>,
      NormalizeWireType<InitiateMultipartBlobStageResponse>
    >
  >();
  assertType<
    IsEqual<paths["/blobs/stages/multipart/{stageId}"]["get"], GetOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<GetResponse>,
      NormalizeWireType<MultipartBlobStageStatusResponse>
    >
  >();
  // Binding the attachment completes the stage, so no completion route exists.
  assertType<
    IsEqual<
      "/blobs/stages/multipart/{stageId}/complete" extends keyof paths
        ? true
        : false,
      false
    >
  >();
});
