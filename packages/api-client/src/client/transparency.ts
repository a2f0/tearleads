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
import type {
  TransparencyConsistencyProofResponse,
  TransparencyInclusionProofResponse,
  TransparencyLogCheckpointResponse,
  TransparencyMonitorEntriesResponse,
  TransparencyTileResponse,
} from "@tearleads/validators/response";
import { bindPrototypeMethods } from "../requestInternals";
import type { RequestResult, RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";

/** Transparency log checkpoints, opaque tiles, proofs, and monitor feeds. */
export class TransparencyArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, TransparencyArea.prototype);
  }

  getTransparencyCheckpointResult(
    logId: string,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<TransparencyLogCheckpointResponse>> {
    return this.context.transport.requestResult(
      getTransparencyCheckpointOperation,
      { params: { logId } },
      options,
    );
  }

  getTransparencyTileResult(
    logId: string,
    tileLevel: number,
    tileIndex: number,
    query: TransparencyTileQuery = {},
    options: RequestResultOptions = {},
  ): Promise<RequestResult<TransparencyTileResponse>> {
    return this.context.transport.requestResult(
      getTransparencyTileOperation,
      { params: { logId, tileIndex, tileLevel }, query },
      options,
    );
  }

  getTransparencyInclusionProofResult(
    logId: string,
    query: TransparencyInclusionProofQuery,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<TransparencyInclusionProofResponse>> {
    return this.context.transport.requestResult(
      getTransparencyInclusionProofOperation,
      { params: { logId }, query },
      options,
    );
  }

  getTransparencyConsistencyProofResult(
    logId: string,
    query: TransparencyConsistencyProofQuery,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<TransparencyConsistencyProofResponse>> {
    return this.context.transport.requestResult(
      getTransparencyConsistencyProofOperation,
      { params: { logId }, query },
      options,
    );
  }

  listTransparencyEntriesResult(
    logId: string,
    query: TransparencyMonitorEntriesQuery = {},
    options: RequestResultOptions = {},
  ): Promise<RequestResult<TransparencyMonitorEntriesResponse>> {
    return this.context.transport.requestResult(
      listTransparencyEntriesOperation,
      { params: { logId }, query },
      options,
    );
  }
}
