import {
  getTransparencyCheckpointOperation,
  getTransparencyConsistencyProofOperation,
  getTransparencyInclusionProofOperation,
  getTransparencyTileOperation,
  listTransparencyEntriesOperation,
  type TransparencyConsistencyProofQuery,
  type TransparencyInclusionProofQuery,
  type TransparencyMonitorEntriesQuery,
  type TransparencyTileQuery,
} from "@tearleads/validators/operation";
import type { TransparencyTileResponse } from "@tearleads/validators/response";
import type { RequestResult, RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";
import {
  bindOneArgOp,
  bindTwoArgOp,
  bindTwoArgOptionalOp,
} from "./operationBinders";

/** Transparency log checkpoints, opaque tiles, proofs, and monitor feeds. */
export function createTransparencyArea(context: ApiClientContext) {
  const t = context.transport;
  return {
    getTransparencyCheckpointResult: bindOneArgOp(
      t,
      getTransparencyCheckpointOperation,
      (logId: string) => ({ params: { logId } }),
    ),
    getTransparencyConsistencyProofResult: bindTwoArgOp(
      t,
      getTransparencyConsistencyProofOperation,
      (logId: string, query: TransparencyConsistencyProofQuery) => ({
        params: { logId },
        query,
      }),
    ),
    getTransparencyInclusionProofResult: bindTwoArgOp(
      t,
      getTransparencyInclusionProofOperation,
      (logId: string, query: TransparencyInclusionProofQuery) => ({
        params: { logId },
        query,
      }),
    ),
    getTransparencyTileResult: (
      logId: string,
      tileLevel: number,
      tileIndex: number,
      query: TransparencyTileQuery = {},
      options: RequestResultOptions = {},
    ): Promise<RequestResult<TransparencyTileResponse>> =>
      t.requestResult(
        getTransparencyTileOperation,
        { params: { logId, tileIndex, tileLevel }, query },
        options,
      ),
    listTransparencyEntriesResult: bindTwoArgOptionalOp(
      t,
      listTransparencyEntriesOperation,
      (logId: string, query: TransparencyMonitorEntriesQuery = {}) => ({
        params: { logId },
        query,
      }),
    ),
  };
}

export type TransparencyArea = ReturnType<typeof createTransparencyArea>;
