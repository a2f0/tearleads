import { create, toBinary } from "@bufbuild/protobuf";
import { RpcResponseSchema } from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

/** The `TearleadsCoreError` that `run` throws. Anything else fails the test. */
export function captureCoreError(run: () => unknown): TearleadsCoreError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof TearleadsCoreError)) {
    throw new Error(
      `Expected TearleadsCoreError, got: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  return caught;
}

/** The wire bytes of an answer that holds `value`. */
export function encodePayloadResponse(
  value: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  return toBinary(
    RpcResponseSchema,
    create(RpcResponseSchema, { result: { case: "payload", value } }),
  );
}

/** Answers every call with a copy of `wire`, and keeps the copies. */
export function replayTransport(wire: Uint8Array<ArrayBuffer>) {
  const responses: Uint8Array[] = [];
  const transport: CoreWasmTransport = {
    coreVersion: () => "0.0.0-test",
    dispatch() {
      const response = wire.slice();
      responses.push(response);
      return response;
    },
  };
  return { responses, transport };
}

/** Passes every call on to `inner`, and keeps the buffers of both directions. */
export function recordingTransport(inner: CoreWasmTransport) {
  const requests: Uint8Array[] = [];
  const responses: Uint8Array[] = [];
  const transport: CoreWasmTransport = {
    coreVersion: () => inner.coreVersion(),
    dispatch(requestBytes) {
      requests.push(requestBytes);
      const responseBytes = inner.dispatch(requestBytes);
      responses.push(responseBytes);
      return responseBytes;
    },
  };
  return { requests, responses, transport };
}
