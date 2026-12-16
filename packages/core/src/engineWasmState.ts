import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";

/** Exported 7-symbol C ABI surface of `tearleads_engine_wasm.wasm`. */
export interface TearleadsEngineWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly tearleads_engine_alloc: (len: number) => number;
  readonly tearleads_engine_call: (reqPtr: number, reqLen: number) => number;
  readonly tearleads_engine_free: (ptr: number, len: number) => void;
  readonly tearleads_engine_proto_call: (
    reqPtr: number,
    reqLen: number,
  ) => number;
  readonly tearleads_engine_result_len: () => number;
  readonly tearleads_engine_version_len: () => number;
  readonly tearleads_engine_version_ptr: () => number;
}

/** Closed lifecycle state of one co-located `EngineWasmHost` instance. */
export type EngineWasmHostState =
  | { readonly status: "uninitialized" }
  | {
      readonly status: "ready";
      readonly exports: TearleadsEngineWasmExports;
    }
  | { readonly status: "disposed" };

/** Events driving [`transitionEngineWasmHostState`]. */
export type EngineWasmHostEvent =
  | {
      readonly type: "INITIALIZED";
      readonly exports: TearleadsEngineWasmExports;
    }
  | { readonly type: "DISPOSE" };

export const INITIAL_ENGINE_WASM_HOST_STATE: EngineWasmHostState = {
  status: "uninitialized",
};

/** Typed error thrown when a WASM trap poisons an `EngineWasmHost` instance. */
export class EngineWasmTrappedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EngineWasmTrappedError";
  }
}

export function resolveBlobEncryptionConfig(
  config: { readonly key: Uint8Array; readonly namespace: string } | undefined,
  fillRandom: (dest: Uint8Array) => void,
): { readonly key: Uint8Array; readonly namespace: string } {
  if (config !== undefined) {
    if (!(config.key instanceof Uint8Array) || config.key.byteLength !== 32) {
      throw new Error(
        "EngineWasmHost blobEncryption.key must be a 32-byte Uint8Array.",
      );
    }
    if (typeof config.namespace !== "string" || config.namespace.length === 0) {
      throw new Error(
        "EngineWasmHost blobEncryption.namespace must be a non-empty string.",
      );
    }
    return { key: config.key.slice(), namespace: config.namespace };
  }
  const ephemeralKey = new Uint8Array(32);
  fillRandom(ephemeralKey);
  return {
    key: ephemeralKey,
    namespace: `ephemeral:${crypto.randomUUID()}`,
  };
}

const MAX_ENGINE_WASM_PAYLOAD_BYTES = 256 * 1024 * 1024;
const MAX_BACKUP_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
// Upper bound for raw attachment-sync blob responses across the WASM bridge
// (Rust enforces 16 MiB for JSON lanes and 64 MiB for AttachmentSync blob GETs).
const MAX_SYNC_HTTP_BODY_BYTES = 64 * 1024 * 1024;
// Sized to fit a max 256 MiB base64 archive (~342 MiB) plus envelope metadata
// while still bounding arbitrary command and Protobuf payloads.
export const MAX_ENGINE_WASM_REQUEST_BYTES = 360 * 1024 * 1024;

export function assertBoundedPayload(bytes: Uint8Array, label: string): void {
  if (bytes.byteLength > MAX_ENGINE_WASM_PAYLOAD_BYTES) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `[invalid_params] ${label} (${bytes.byteLength} bytes) exceeds ${MAX_ENGINE_WASM_PAYLOAD_BYTES}-byte limit`,
    );
  }
}

export function assertStreamChunkBounds(bytes: Uint8Array): void {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_BACKUP_STREAM_CHUNK_BYTES
  ) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `Backup stream chunk byteLength (${bytes.byteLength}) must be in 1..=${MAX_BACKUP_STREAM_CHUNK_BYTES}.`,
    );
  }
}

export function assertBoundedSyncHttpBody(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_SYNC_HTTP_BODY_BYTES) {
    throw new Error(
      `[invalid_params] sync HTTP body (${bytes.byteLength} bytes) exceeds ${MAX_SYNC_HTTP_BODY_BYTES}-byte limit`,
    );
  }
}

export function readWasmMemorySlice(
  exp: TearleadsEngineWasmExports,
  ptr: number,
  len: number,
): Uint8Array {
  if (ptr === 0 || len === 0) {
    return new Uint8Array(0);
  }
  return new Uint8Array(exp.memory.buffer, ptr >>> 0, len >>> 0).slice();
}

export function writeWasmMemoryBuffer(
  exp: TearleadsEngineWasmExports,
  bytes: Uint8Array,
): number {
  if (bytes.byteLength === 0) {
    return 0;
  }
  const ptr = exp.tearleads_engine_alloc(bytes.byteLength) >>> 0;
  if (ptr === 0) {
    throw new Error(
      `tearleads-engine-wasm failed to allocate ${bytes.byteLength} host bytes`,
    );
  }
  new Uint8Array(exp.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return ptr;
}

export function invokeWasmCommandRaw(
  exp: TearleadsEngineWasmExports,
  callExport: (reqPtr: number, reqLen: number) => number,
  reqBytes: Uint8Array,
  onTrap: (
    exp: TearleadsEngineWasmExports,
    reqPtr: number,
    reqLen: number,
    called: boolean,
    trapError: unknown,
  ) => never,
  freeOrPoison: (
    exp: TearleadsEngineWasmExports,
    ptr: number,
    len: number,
  ) => void,
): Uint8Array {
  const reqLen = reqBytes.byteLength;
  let reqPtr = 0;
  if (reqLen > 0) {
    try {
      reqPtr = exp.tearleads_engine_alloc(reqLen) >>> 0;
    } catch (trapError: unknown) {
      onTrap(exp, 0, reqLen, false, trapError);
    }
    if (reqPtr === 0) {
      throw new Error(
        `tearleads-engine-wasm failed to allocate ${reqLen} request bytes`,
      );
    }
    try {
      new Uint8Array(exp.memory.buffer, reqPtr, reqLen).set(reqBytes);
    } catch (copyError: unknown) {
      freeOrPoison(exp, reqPtr, reqLen);
      throw copyError;
    }
  }
  let respPtr: number;
  let respLen: number;
  try {
    respPtr = callExport(reqPtr, reqLen) >>> 0;
    respLen = exp.tearleads_engine_result_len() >>> 0;
  } catch (trapError: unknown) {
    onTrap(exp, reqPtr, reqLen, true, trapError);
  }
  let respBytes: Uint8Array;
  try {
    respBytes =
      respPtr === 0 || respLen === 0
        ? new Uint8Array(0)
        : new Uint8Array(exp.memory.buffer, respPtr, respLen).slice();
  } catch (readError: unknown) {
    freeOrPoison(exp, respPtr, respLen);
    throw readError;
  }
  freeOrPoison(exp, respPtr, respLen);
  return respBytes;
}

/** Pure state transition function for `EngineWasmHost`. */
export function transitionEngineWasmHostState(
  state: EngineWasmHostState,
  event: EngineWasmHostEvent,
): EngineWasmHostState {
  switch (event.type) {
    case "INITIALIZED":
      if (state.status !== "uninitialized") {
        return state;
      }
      return { status: "ready", exports: event.exports };
    case "DISPOSE":
      return { status: "disposed" };
  }
}
