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
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import {
  encodeRpcRequestWire,
  schemaMayContainBytes,
  tryUnwrapRpcPayload,
} from "./rpcWire";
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
 * Rejects strings containing lone UTF-16 surrogates before Protobuf UTF-8
 * encoding can silently replace them with U+FFFD and collapse distinct inputs.
 */
export function assertWellFormedString(
  label: string,
  value: string | undefined,
): void {
  if (value !== undefined && !value.isWellFormed()) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `${label} must be well-formed Unicode`,
    );
  }
}

/**
 * Copies every decoded `Uint8Array` field onto its own isolated `ArrayBuffer`.
 *
 * `fromBinary` returns `subarray` views into the single response buffer, which
 * would otherwise cause `publicKey` and `secretKey` fields from the same
 * response to share an underlying `ArrayBuffer` (leaking secret bytes across
 * structured-clone boundaries like `postMessage` or IndexedDB) and would be
 * cleared when the response buffer is zeroed below.
 */
function detachBytesFields(value: unknown): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index];
      if (item instanceof Uint8Array) {
        value[index] = item.slice();
      } else {
        detachBytesFields(item);
      }
    }
    return;
  }
  for (const key of Object.keys(value)) {
    const entry: unknown = Reflect.get(value, key);
    if (entry instanceof Uint8Array) {
      Reflect.set(value, key, entry.slice());
    } else {
      detachBytesFields(entry);
    }
  }
}

function unwrapRpcResponsePayload(
  method: string,
  responseBytes: Uint8Array,
): Uint8Array {
  const fastPayload = tryUnwrapRpcPayload(responseBytes);
  if (fastPayload !== undefined) {
    return fastPayload;
  }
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
  return response.result.value;
}

const READ_OPTIONS = { readUnknownFields: false } as const;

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
  const envelope = encodeRpcRequestWire(method, payload);
  let responseBytes: Uint8Array | undefined;
  try {
    responseBytes = transport.dispatch(envelope);
    const responsePayload = unwrapRpcResponsePayload(method, responseBytes);
    // Drop unknown fields so neither top-level nor nested messages can retain
    // `$unknown[].data` subarray views into `responseBytes` after zeroization.
    const decoded = fromBinary(responseSchema, responsePayload, READ_OPTIONS);
    if (schemaMayContainBytes(responseSchema)) {
      detachBytesFields(decoded);
    }
    return decoded;
  } finally {
    payload.fill(0);
    envelope.fill(0);
    responseBytes?.fill(0);
  }
}
