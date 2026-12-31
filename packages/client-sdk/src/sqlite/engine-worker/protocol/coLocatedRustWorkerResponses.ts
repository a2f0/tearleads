import { ErrorCode, TearleadsCoreError } from "@tearleads/core";
import {
  type CoLocatedRustWorkerResponse,
  zeroFrame,
} from "../coLocatedRustWorkerProtocol";

export function describeWorkerError(error: unknown): string {
  if (error instanceof TearleadsCoreError) {
    const codeName = ErrorCode[error.code] ?? String(error.code);
    return error.message.length > 0
      ? `[${codeName}] ${error.message}`
      : `[${codeName}]`;
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

function rawProtoResponseBytes(
  response: CoLocatedRustWorkerResponse,
): Uint8Array | null {
  return response.ok && response.payload.kind === "rawProto"
    ? response.payload.bytes
    : null;
}

function collectWorkerTransferables(bytes: Uint8Array | null): Transferable[] {
  if (
    bytes !== null &&
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return [bytes.buffer];
  }
  return [];
}

/**
 * Posts one response to the tab. An encoded `RpcResponse` is transferred, so
 * no copy of it stays in the worker; if it could only be copied, or could not
 * be posted at all, the worker's bytes are zeroed here.
 */
export function postWorkerResponseSafely(
  postMessage: (
    message: CoLocatedRustWorkerResponse,
    transfer?: Transferable[],
  ) => void,
  response: CoLocatedRustWorkerResponse,
): void {
  const responseBytes = rawProtoResponseBytes(response);
  try {
    const transfer = collectWorkerTransferables(responseBytes);
    if (transfer.length > 0) postMessage(response, transfer);
    else postMessage(response);
  } catch (postError: unknown) {
    try {
      postMessage({
        error: describeWorkerError(postError),
        id: response.id,
        ok: false,
      });
    } catch {
      // Scope is unreachable; avoid surfacing an unhandled rejection.
    }
  } finally {
    zeroFrame(responseBytes);
  }
}
