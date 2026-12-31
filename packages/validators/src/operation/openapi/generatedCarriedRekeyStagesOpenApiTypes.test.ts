import { test } from "bun:test";
import type {
  CreateCarriedRekeyStageRequest,
  UploadCarriedRekeyStageChunkRequest,
} from "../../request";
import type { CarriedRekeyStageStatusResponse } from "../../response";
import {
  assertTypes,
  type PathOperationMatches,
  type PathRequestResponseWireAssignable,
  type PathResponseWireEqual,
  type RequestWireEqual,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match carried-rekey stage contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/containers/carried-rekey-stages",
        "post",
        "containers.carriedRekeyStages.create"
      >,
      RequestWireEqual<
        "containers.carriedRekeyStages.create",
        CreateCarriedRekeyStageRequest
      >,
      ResponseWireEqual<
        "containers.carriedRekeyStages.create",
        CarriedRekeyStageStatusResponse,
        201
      >,
      PathResponseWireEqual<
        "/containers/carried-rekey-stages/{stageId}",
        "get",
        "containers.carriedRekeyStages.get",
        CarriedRekeyStageStatusResponse
      >,
      PathRequestResponseWireAssignable<
        "/containers/carried-rekey-stages/{stageId}/chunks",
        "put",
        "containers.carriedRekeyStages.uploadChunk",
        UploadCarriedRekeyStageChunkRequest,
        CarriedRekeyStageStatusResponse
      >,
      PathOperationMatches<
        "/containers/carried-rekey-stages/{stageId}",
        "delete",
        "containers.carriedRekeyStages.abandon"
      >,
    ]
  >();
});
