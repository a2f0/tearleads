import { FFIType, JSCallback, ptr } from "bun:ffi";
import { fromBinary } from "@bufbuild/protobuf";
import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { EngineSliceMethods } from "../engine/engineSliceTypes";
import { createEngineProtoMethods } from "../engine-proto/engineProtoMethods";
import {
  MAX_ENGINE_WASM_REQUEST_BYTES,
  resolveBlobEncryptionConfig,
} from "../engine-wasm/engineWasmState";
import type { EngineWasmSyncMethods } from "../engine-wasm/engineWasmSyncTypes";
import type { EngineWasmBlobEncryption } from "../engine-wasm/engineWasmTypes";
import { RpcResponseSchema } from "../generated/tearleads/core/v1/rpc_pb";
import { createEngineSystemServiceClient } from "../generated/tearleads/engine/v1/system_client";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
  nativeSlicePtr,
  parseNativeErrorEnvelope,
  takeNativeOutputBytes,
} from "../nativeLibrary";
import { tryUnwrapRpcPayload } from "../rpcWire";
import type { CoreWasmTransport } from "../transport";
import {
  createNativeSyncMethods,
  type NativeSyncDriverConfig,
  type NativeSyncEnableResult,
} from "./nativeEngineSync";

export type { NativeSyncDriverConfig, NativeSyncEnableResult };

const UTF8_ENCODER = new TextEncoder();
const STORE_KEY_BYTES = 32;

export class NativeEngineError extends Error {
  readonly kind: string;
  readonly sqliteMessage: string | undefined;

  constructor(kind: string, message: string, sqliteMessage?: string) {
    super(message);
    this.name = "NativeEngineError";
    this.kind = kind;
    this.sqliteMessage = sqliteMessage;
  }
}

export interface NativeEngineOpenOptions {
  readonly blobEncryption?: EngineWasmBlobEncryption;
  readonly runtimePeerSeed?: string;
  /** Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`, `seedLocalSyncRefusals`). Defaults to `false`. */
  readonly allowLocalSeeding?: boolean;
}

export interface NativePersistentEngineOptions {
  /** Required persistent 32-byte AES-256-GCM key + namespace so disk blobs remain decryptable across reopens. */
  readonly blobEncryption: EngineWasmBlobEncryption;
  readonly runtimePeerSeed?: string;
  /** Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`, `seedLocalSyncRefusals`). Defaults to `false`. */
  readonly allowLocalSeeding?: boolean;
  /**
   * Optional write-lock guard invoked synchronously before SQLite/blob mutations.
   * Must NOT re-enter methods on the same {@link NativeEngineHost} handle (the
   * native instance mutex is non-reentrant and would deadlock).
   */
  readonly assertWritable?: (() => void) | undefined;
}

export interface NativeEngineHost
  extends EngineDomainMethods,
    EngineSliceMethods,
    EngineWasmSyncMethods {
  /**
   * Executes one binary `tearleads.core.v1.RpcRequest` targeting stateful
   * `tearleads.engine.*` Protobuf services against
   * `tearleads_native_engine_proto_call` and returns the encoded
   * `tearleads.core.v1.RpcResponse` bytes.
   */
  callRawProto(requestBytes: Uint8Array): Uint8Array;
  /**
   * Enables or disables the in-process Rust `NativeSyncDriver` via
   * `tearleads_native_engine_enable_native_sync`. Returns the monotonic driver
   * epoch (`>= 1` when enabled, `0` when disabled) to pass to `pollEventsJson`.
   */
  enableNativeSync(config: NativeSyncDriverConfig): NativeSyncEnableResult;
  /**
   * Drains queued push events for `expectedEpoch` via
   * `tearleads_native_engine_poll_events`, waiting up to `timeoutMs` (clamped
   * to 0..30,000 ms; pass `0` for a non-blocking drain on a single-threaded
   * event loop). Returns UTF-8 JSON `{ closed, epoch, events }`.
   */
  pollEventsJson(expectedEpoch: number, timeoutMs?: number): string;
  protoTransport(): CoreWasmTransport;
  close(): void;
}

interface GuardHandle {
  readonly addr: bigint;
  clearError(): void;
  close(): void;
  takeError(): unknown;
}

function createGuardHandle(
  assertWritable: (() => void) | undefined,
): GuardHandle | undefined {
  if (!assertWritable) return undefined;
  let capturedError: unknown;
  const callback = new JSCallback(
    () => {
      try {
        assertWritable();
        return 0;
      } catch (error) {
        capturedError ??= error;
        return 1;
      }
    },
    { args: [], returns: FFIType.i32 },
  );
  if (callback.ptr === null) {
    callback.close();
    throw new NativeEngineError(
      "invalid",
      "Failed to allocate native engine write-guard callback.",
    );
  }
  const addr = BigInt(callback.ptr);
  return {
    addr,
    clearError() {
      capturedError = undefined;
    },
    close() {
      capturedError = undefined;
      callback.close();
    },
    takeError() {
      const error = capturedError;
      capturedError = undefined;
      return error;
    },
  };
}

function toNativeError(
  library: NativeLibrary,
  errPtr: bigint,
  errLen: bigint,
  fallbackMessage: string,
  guard: GuardHandle | undefined,
): Error {
  const bytes = takeNativeOutputBytes(library, errPtr, errLen);
  const envelope = parseNativeErrorEnvelope(bytes, fallbackMessage);
  const nativeError = new NativeEngineError(
    envelope.kind,
    envelope.message,
    envelope.sqliteMessage,
  );
  const captured = guard?.takeError();
  if (nativeError.kind === "lock_lost" && captured instanceof Error) {
    return captured;
  }
  return nativeError;
}

function isRpcErrorResponse(respBytes: Uint8Array): boolean {
  if (tryUnwrapRpcPayload(respBytes) !== undefined) return false;
  return fromBinary(RpcResponseSchema, respBytes).result.case === "error";
}

function defaultFillRandom(dest: Uint8Array): void {
  crypto.getRandomValues(dest);
}

function installInitialBlobKey(
  transport: CoreWasmTransport,
  close: () => void,
  options: NativeEngineOpenOptions,
): void {
  const blobEnc = resolveBlobEncryptionConfig(
    options.blobEncryption,
    defaultFillRandom,
  );
  try {
    createEngineSystemServiceClient(transport).installBlobKey({
      allowLocalSeeding: options.allowLocalSeeding === true,
      blobKey: blobEnc.key,
      blobNamespace: blobEnc.namespace,
    });
  } catch (error) {
    close();
    throw error;
  } finally {
    blobEnc.key.fill(0);
  }
}

function invokeNativeEngineProtoCall(
  library: NativeLibrary,
  handle: bigint,
  reqBytes: Uint8Array,
  guard: GuardHandle | undefined,
  outPtr: BigUint64Array,
  outLen: BigUint64Array,
): Uint8Array {
  if (reqBytes.byteLength > MAX_ENGINE_WASM_REQUEST_BYTES) {
    throw new NativeEngineError(
      "invalid",
      `Engine request exceeds ${MAX_ENGINE_WASM_REQUEST_BYTES} bytes.`,
    );
  }
  outPtr[0] = 0n;
  outLen[0] = 0n;
  guard?.clearError();
  const status = library.symbols.tearleads_native_engine_proto_call(
    handle,
    nativeSlicePtr(reqBytes),
    BigInt(reqBytes.byteLength),
    ptr(outPtr),
    ptr(outLen),
  );
  if (status !== 0) {
    throw toNativeError(
      library,
      outPtr[0] ?? 0n,
      outLen[0] ?? 0n,
      "Native engine proto RPC failed.",
      guard,
    );
  }
  return takeNativeOutputBytes(library, outPtr[0] ?? 0n, outLen[0] ?? 0n);
}

function readNativeCoreVersion(
  library: NativeLibrary,
  outPtr: BigUint64Array,
  outLen: BigUint64Array,
): string {
  outPtr[0] = 0n;
  outLen[0] = 0n;
  const status = library.symbols.tearleads_native_core_version(
    ptr(outPtr),
    ptr(outLen),
  );
  if (status !== 0) {
    throw toNativeError(
      library,
      outPtr[0] ?? 0n,
      outLen[0] ?? 0n,
      "Failed to read native core version.",
      undefined,
    );
  }
  const bytes = takeNativeOutputBytes(
    library,
    outPtr[0] ?? 0n,
    outLen[0] ?? 0n,
  );
  return decodeNativeUtf8(bytes);
}

function wrapEngineHandle(
  library: NativeLibrary,
  handle: bigint,
  guard: GuardHandle | undefined,
  options: NativeEngineOpenOptions,
): NativeEngineHost {
  let closed = false;
  const outPtr = new BigUint64Array(1);
  const outLen = new BigUint64Array(1);
  const runtimePeerSeed =
    options.runtimePeerSeed && options.runtimePeerSeed.length > 0
      ? options.runtimePeerSeed
      : crypto.randomUUID();

  const assertOpen = (): void => {
    if (closed) {
      throw new NativeEngineError("invalid", "Native engine handle is closed.");
    }
  };

  const callRawProto = (requestBytes: Uint8Array): Uint8Array => {
    assertOpen();
    const respBytes = invokeNativeEngineProtoCall(
      library,
      handle,
      requestBytes,
      guard,
      outPtr,
      outLen,
    );
    const captured = guard?.takeError();
    if (captured instanceof Error && isRpcErrorResponse(respBytes)) {
      respBytes.fill(0);
      throw captured;
    }
    return respBytes;
  };

  const syncMethods = createNativeSyncMethods({
    assertOpen,
    handle,
    hasJsGuard: guard !== undefined,
    isClosed: () => closed,
    library,
    makeError: (kind, message, sqliteMessage) =>
      new NativeEngineError(kind, message, sqliteMessage),
    outLen,
    outPtr,
  });

  const protoTransport = (): CoreWasmTransport => ({
    coreVersion: () => {
      assertOpen();
      return readNativeCoreVersion(library, outPtr, outLen);
    },
    dispatch: callRawProto,
  });

  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      library.symbols.tearleads_native_engine_close(handle);
    } finally {
      guard?.close();
    }
  };

  const transport = protoTransport();
  installInitialBlobKey(transport, close, options);

  return {
    ...createEngineProtoMethods(transport, runtimePeerSeed),
    ...syncMethods,
    callRawProto,
    close,
    protoTransport,
  };
}

/**
 * Opens an ephemeral in-memory native Rust Tearleads engine handle executing
 * the exact same command bus as `tearleads-engine-wasm` over native SQLite3MC
 * and an in-memory encrypted blob store.
 */
export function openNativeMemoryEngine(
  options: NativeEngineOpenOptions = {},
): NativeEngineHost {
  const library = loadNativeLibrary();
  const outHandle = new BigUint64Array(1);
  const outErrPtr = new BigUint64Array(1);
  const outErrLen = new BigUint64Array(1);
  const status = library.symbols.tearleads_native_engine_open_memory(
    ptr(outHandle),
    ptr(outErrPtr),
    ptr(outErrLen),
  );
  if (status !== 0) {
    throw toNativeError(
      library,
      outErrPtr[0] ?? 0n,
      outErrLen[0] ?? 0n,
      "Failed to open native memory engine.",
      undefined,
    );
  }
  return wrapEngineHandle(library, outHandle[0] ?? 0n, undefined, options);
}

/**
 * Opens a persistent ChaCha20-encrypted native SQLite + HMAC-named disk blob
 * Rust Tearleads engine handle.
 */
export function openNativePersistentEngine(
  databaseFile: string,
  key: Uint8Array,
  blobDirectory: string,
  options: NativePersistentEngineOptions,
): NativeEngineHost {
  if (key.byteLength !== STORE_KEY_BYTES) {
    throw new NativeEngineError("invalid", "A store key is 32 bytes.");
  }
  if (!options?.blobEncryption) {
    throw new NativeEngineError(
      "invalid",
      "Persistent native engine requires explicit blobEncryption.",
    );
  }
  const library = loadNativeLibrary();
  const pathBytes = UTF8_ENCODER.encode(databaseFile);
  const blobDirBytes = UTF8_ENCODER.encode(blobDirectory);
  const keyCopy = new Uint8Array(key);
  const guard = createGuardHandle(options.assertWritable);
  const outHandle = new BigUint64Array(1);
  const outErrPtr = new BigUint64Array(1);
  const outErrLen = new BigUint64Array(1);
  try {
    const status = library.symbols.tearleads_native_engine_open_persistent(
      ptr(pathBytes),
      BigInt(pathBytes.byteLength),
      ptr(keyCopy),
      BigInt(keyCopy.byteLength),
      ptr(blobDirBytes),
      BigInt(blobDirBytes.byteLength),
      guard?.addr ?? 0n,
      ptr(outHandle),
      ptr(outErrPtr),
      ptr(outErrLen),
    );
    if (status !== 0) {
      const error = toNativeError(
        library,
        outErrPtr[0] ?? 0n,
        outErrLen[0] ?? 0n,
        "Failed to open native persistent engine.",
        guard,
      );
      guard?.close();
      throw error;
    }
    return wrapEngineHandle(library, outHandle[0] ?? 0n, guard, options);
  } finally {
    keyCopy.fill(0);
  }
}
