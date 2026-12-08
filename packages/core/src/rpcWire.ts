import {
  type DescField,
  type DescMessage,
  ScalarType,
} from "@bufbuild/protobuf";

const UTF8_ENCODER = new TextEncoder();
const MAX_CACHED_METHOD_PREFIXES = 512;
const METHOD_PREFIX_CACHE = new Map<string, Uint8Array>();
const BYTES_SCHEMA_CACHE = new WeakMap<DescMessage, boolean>();

/** Tag byte for `RpcRequest.method` (field 1, length-delimited) and `RpcResponse.payload` (field 1, length-delimited). */
const FIELD_1_BYTES_TAG = 0x0a;
/** Tag byte for `RpcRequest.payload` (field 2, length-delimited). */
const FIELD_2_BYTES_TAG = 0x12;

function varintByteLength(value: number): number {
  const v = value >>> 0;
  if (v < 0x80) return 1;
  if (v < 0x4000) return 2;
  if (v < 0x20_0000) return 3;
  if (v < 0x1000_0000) return 4;
  return 5;
}

function writeVarint(buf: Uint8Array, offset: number, value: number): number {
  let v = value >>> 0;
  let pos = offset;
  while (v >= 0x80) {
    buf[pos] = (v & 0x7f) | 0x80;
    v >>>= 7;
    pos += 1;
  }
  buf[pos] = v;
  return pos + 1;
}

function getMethodFieldPrefix(method: string): Uint8Array {
  if (method.length === 0) {
    return new Uint8Array(0);
  }
  const cached = METHOD_PREFIX_CACHE.get(method);
  if (cached !== undefined) {
    return cached;
  }
  const utf8 = UTF8_ENCODER.encode(method);
  const prefix = new Uint8Array(
    1 + varintByteLength(utf8.byteLength) + utf8.byteLength,
  );
  prefix[0] = FIELD_1_BYTES_TAG;
  const bodyOffset = writeVarint(prefix, 1, utf8.byteLength);
  prefix.set(utf8, bodyOffset);
  if (METHOD_PREFIX_CACHE.size < MAX_CACHED_METHOD_PREFIXES) {
    METHOD_PREFIX_CACHE.set(method, prefix);
  }
  return prefix;
}

/**
 * Encodes `tearleads.core.v1.RpcRequest { method = 1, payload = 2 }` directly
 * into a fresh wire buffer (byte-identical to `toBinary(RpcRequestSchema, ...)`).
 * Always returns a fresh `Uint8Array` so callers can unconditionally zeroize it.
 */
export function encodeRpcRequestWire(
  method: string,
  payload: Uint8Array,
): Uint8Array {
  const prefix = getMethodFieldPrefix(method);
  const payloadLen = payload.byteLength;
  if (payloadLen === 0) {
    return prefix.slice();
  }
  const out = new Uint8Array(
    prefix.byteLength + 1 + varintByteLength(payloadLen) + payloadLen,
  );
  if (prefix.byteLength > 0) {
    out.set(prefix, 0);
  }
  let pos = prefix.byteLength;
  out[pos] = FIELD_2_BYTES_TAG;
  pos = writeVarint(out, pos + 1, payloadLen);
  out.set(payload, pos);
  return out;
}

/**
 * Fast-path wire extractor for a single-field `RpcResponse { bytes payload = 1 }`.
 * Returns a `subarray` of `responseBytes` when the wire buffer contains exactly
 * field 1 (`payload`), or `undefined` so the caller falls back to full
 * `fromBinary(RpcResponseSchema, responseBytes)` (errors, empty responses,
 * multi-field envelopes, or malformed varints).
 */
export function tryUnwrapRpcPayload(
  responseBytes: Uint8Array,
): Uint8Array | undefined {
  const totalLen = responseBytes.byteLength;
  if (totalLen < 2 || responseBytes[0] !== FIELD_1_BYTES_TAG) {
    return undefined;
  }
  let payloadLen = 0;
  let shift = 0;
  let pos = 1;
  while (pos < totalLen) {
    const byte = responseBytes[pos] ?? 0;
    pos += 1;
    // Reject varints exceeding 32-bit unsigned range (5th byte high bits set).
    if (shift === 28 && (byte & 0xf0) !== 0) {
      return undefined;
    }
    payloadLen = (payloadLen | ((byte & 0x7f) << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      return pos + payloadLen === totalLen
        ? responseBytes.subarray(pos, totalLen)
        : undefined;
    }
    shift += 7;
    if (shift > 28) {
      return undefined;
    }
  }
  return undefined;
}

function fieldMayContainBytes(
  field: DescField,
  visited: Set<DescMessage>,
): boolean {
  switch (field.fieldKind) {
    case "scalar":
      return field.scalar === ScalarType.BYTES;
    case "enum":
      return false;
    case "message":
      return messageMayContainBytes(field.message, visited);
    case "list":
      if (field.listKind === "scalar") {
        return field.scalar === ScalarType.BYTES;
      }
      if (field.listKind === "message") {
        return messageMayContainBytes(field.message, visited);
      }
      return false;
    case "map":
      if (field.mapKind === "scalar") {
        return field.scalar === ScalarType.BYTES;
      }
      if (field.mapKind === "message") {
        return messageMayContainBytes(field.message, visited);
      }
      return false;
    default:
      return true;
  }
}

function messageMayContainBytes(
  schema: DescMessage,
  visited: Set<DescMessage>,
): boolean {
  if (visited.has(schema)) {
    return false;
  }
  visited.add(schema);
  for (const field of schema.fields) {
    if (fieldMayContainBytes(field, visited)) {
      return true;
    }
  }
  return false;
}

/**
 * Reports whether `schema` (or any transitively reachable nested/list/map
 * message) declares a `bytes` field. Cached per root `DescMessage` descriptor.
 */
export function schemaMayContainBytes(schema: DescMessage): boolean {
  const cached = BYTES_SCHEMA_CACHE.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const result = messageMayContainBytes(schema, new Set());
  BYTES_SCHEMA_CACHE.set(schema, result);
  return result;
}
