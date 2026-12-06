import {
  create,
  type DescMessage,
  fromBinary,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";
import {
  ErrorCode,
  RpcRequestSchema,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/core_pb";
import type { CoreWasmTransport } from "./transport";

export class TearleadsCoreError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "TearleadsCoreError";
    this.code = code;
  }
}

/**
 * Executes a single unary Protobuf RPC synchronously across the WASM FFI
 * boundary, returning the decoded response message or throwing a structured
 * `TearleadsCoreError`.
 */
export function callCoreRpc<Req extends DescMessage, Resp extends DescMessage>(
  transport: CoreWasmTransport,
  method: string,
  requestSchema: Req,
  responseSchema: Resp,
  request?: MessageInitShape<Req>,
): MessageShape<Resp> {
  const payload = toBinary(requestSchema, create(requestSchema, request));
  const envelope = toBinary(
    RpcRequestSchema,
    create(RpcRequestSchema, { method, payload }),
  );
  const responseBytes = transport.dispatch(envelope);
  const response = fromBinary(RpcResponseSchema, responseBytes);

  if (response.result.case === "error") {
    throw new TearleadsCoreError(
      response.result.value.code,
      response.result.value.message,
    );
  }

  if (response.result.case !== "payload") {
    throw new TearleadsCoreError(
      ErrorCode.INTERNAL,
      `empty RPC response for ${method}`,
    );
  }

  return fromBinary(responseSchema, response.result.value);
}
