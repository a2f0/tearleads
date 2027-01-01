import { ptr } from "bun:ffi";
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
  parseNativeErrorEnvelope,
} from "../nativeLibrary";
import { tryUnwrapRpcPayload } from "../rpcWire";
import type { CoreWasmTransport } from "../transport";
import {
  callNativeOutput,
  createNativeOutputSlots,
  createNativeWriteGuard,
  type NativeOutputSlots,
  type NativeWriteGuard,
  nativeSliceArgs,
  openNativeHandle,
} from "./nativeCall";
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

function toNativeError(
  envelopeBytes: Uint8Array,
  fallbackMessage: string,
  guard: NativeWriteGuard | undefined,
): Error {
  const envelope = parseNativeErrorEnvelope(envelopeBytes, fallbackMessage);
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
  guard: NativeWriteGuard | undefined,
  slots: NativeOutputSlots,
): Uint8Array {
  if (reqBytes.byteLength > MAX_ENGINE_WASM_REQUEST_BYTES) {
    throw new NativeEngineError(
      "invalid",
      `Engine request exceeds ${MAX_ENGINE_WASM_REQUEST_BYTES} bytes.`,
    );
  }
  guard?.clearError();
  return callNativeOutput({
    invoke: (outPtr, outLen) =>
      library.symbols.tearleads_native_engine_proto_call(
        handle,
        ...nativeSliceArgs(reqBytes),
        outPtr,
        outLen,
      ),
    library,
    slots,
    toError: (bytes) =>
      toNativeError(bytes, "Native engine proto RPC failed.", guard),
  });
}

function readNativeCoreVersion(
  library: NativeLibrary,
  slots: NativeOutputSlots,
): string {
  const bytes = callNativeOutput({
    invoke: (outPtr, outLen) =>
      library.symbols.tearleads_native_core_version(outPtr, outLen),
    library,
    slots,
    toError: (envelope) =>
      toNativeError(envelope, "Failed to read native core version.", undefined),
  });
  return decodeNativeUtf8(bytes);
}

function wrapEngineHandle(
  library: NativeLibrary,
  handle: bigint,
  guard: NativeWriteGuard | undefined,
  options: NativeEngineOpenOptions,
): NativeEngineHost {
  let closed = false;
  const slots = createNativeOutputSlots();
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
      slots,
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
    slots,
  });

  const protoTransport = (): CoreWasmTransport => ({
    coreVersion: () => {
      assertOpen();
      return readNativeCoreVersion(library, slots);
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
  const handle = openNativeHandle({
    invoke: library.symbols.tearleads_native_engine_open_memory,
    library,
    toError: (bytes) =>
      toNativeError(bytes, "Failed to open native memory engine.", undefined),
  });
  return wrapEngineHandle(library, handle, undefined, options);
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
  const guard = createNativeWriteGuard(
    options.assertWritable,
    () =>
      new NativeEngineError(
        "invalid",
        "Failed to allocate native engine write-guard callback.",
      ),
  );
  try {
    const handle = openNativeHandle({
      invoke: (outHandle, outErrPtr, outErrLen) =>
        library.symbols.tearleads_native_engine_open_persistent(
          ptr(pathBytes),
          BigInt(pathBytes.byteLength),
          ptr(keyCopy),
          BigInt(keyCopy.byteLength),
          ptr(blobDirBytes),
          BigInt(blobDirBytes.byteLength),
          guard?.addr ?? 0n,
          outHandle,
          outErrPtr,
          outErrLen,
        ),
      library,
      toError: (bytes) => {
        const error = toNativeError(
          bytes,
          "Failed to open native persistent engine.",
          guard,
        );
        guard?.close();
        return error;
      },
    });
    return wrapEngineHandle(library, handle, guard, options);
  } finally {
    keyCopy.fill(0);
  }
}
