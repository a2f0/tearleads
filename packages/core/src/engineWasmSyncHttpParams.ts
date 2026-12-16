import { encodeBase64 } from "./engineWasmCodec";
import { assertBoundedSyncHttpBody } from "./engineWasmState";
import type { EngineWasmSyncHttpResponse } from "./engineWasmSyncTypes";

/** `syncDeliverHttpResponse` parameters, refusing a body over the size limit. */
export function encodeSyncHttpResponseParams(
  requestId: number,
  response: EngineWasmSyncHttpResponse,
): Record<string, unknown> {
  assertBoundedSyncHttpBody(response.body);
  return {
    bodyBase64: encodeBase64(response.body),
    headers: response.headers,
    requestId,
    status: response.status,
  };
}
