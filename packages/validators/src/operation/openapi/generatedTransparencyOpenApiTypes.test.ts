import { test } from "bun:test";
import type {
  TransparencyConsistencyProofResponse,
  TransparencyInclusionProofResponse,
  TransparencyLogCheckpointResponse,
  TransparencyMonitorEntriesResponse,
  TransparencyTileResponse,
} from "../../response";
import {
  assertTypes,
  type PathResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match transparency log read contracts", () => {
  assertTypes<
    [
      PathResponseWireEqual<
        "/transparency/logs/{logId}/checkpoint",
        "get",
        "transparency.checkpoint.get",
        TransparencyLogCheckpointResponse
      >,
      PathResponseWireEqual<
        "/transparency/logs/{logId}/tiles/{tileLevel}/{tileIndex}",
        "get",
        "transparency.tiles.get",
        TransparencyTileResponse
      >,
      PathResponseWireEqual<
        "/transparency/logs/{logId}/proofs/inclusion",
        "get",
        "transparency.proofs.inclusion.get",
        TransparencyInclusionProofResponse
      >,
      PathResponseWireEqual<
        "/transparency/logs/{logId}/proofs/consistency",
        "get",
        "transparency.proofs.consistency.get",
        TransparencyConsistencyProofResponse
      >,
      PathResponseWireEqual<
        "/transparency/logs/{logId}/entries",
        "get",
        "transparency.entries.list",
        TransparencyMonitorEntriesResponse
      >,
    ]
  >();
});
