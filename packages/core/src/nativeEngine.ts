import { FFIType, JSCallback, ptr } from "bun:ffi";
import { createEngineDomainMethods } from "./engineCommands";
import type { EngineDomainMethods } from "./engineCommandTypes";
import type { EngineSliceMethods } from "./engineSliceTypes";
import { encodeBase64 } from "./engineWasmCodec";
import { unwrapEnvelope } from "./engineWasmDecoders";
import {
  MAX_ENGINE_WASM_REQUEST_JSON_BYTES,
  resolveBlobEncryptionConfig,
} from "./engineWasmState";
import { createEngineWasmSyncMethods } from "./engineWasmSyncMethods";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import type { EngineWasmBlobEncryption } from "./engineWasmTypes";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
  parseNativeErrorEnvelope,
  takeNativeOutputBytes,
} from "./nativeLibrary";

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
   * Executes one raw UTF-8 JSON engine request (`{"method":...,"params":...}`)
   * directly against `tearleads_native_engine_call` and returns the raw UTF-8
   * JSON response envelope (`{"ok":true,"result":{...}}` or `{"ok":false,...}`).
   */
  callRawJson(requestJson: string): string;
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

function unwrapWithGuard(
  parsed: unknown,
  guard: GuardHandle | undefined,
): Record<string, unknown> {
  try {
    return unwrapEnvelope(parsed);
  } catch (error) {
    const captured = guard?.takeError();
    if (captured instanceof Error) {
      throw captured;
    }
    throw error;
  }
}

function defaultFillRandom(dest: Uint8Array): void {
  crypto.getRandomValues(dest);
}

function installInitialBlobKey(
  callJson: (
    method: string,
    params?: Record<string, unknown>,
  ) => Record<string, unknown>,
  close: () => void,
  options: NativeEngineOpenOptions,
): void {
  const blobEnc = resolveBlobEncryptionConfig(
    options.blobEncryption,
    defaultFillRandom,
  );
  try {
    callJson("installBlobKey", {
      ...(options.allowLocalSeeding === true
        ? { allowLocalSeeding: true }
        : {}),
      blobKeyBase64: encodeBase64(blobEnc.key),
      blobNamespace: blobEnc.namespace,
    });
  } catch (error) {
    close();
    throw error;
  } finally {
    blobEnc.key.fill(0);
  }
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

  const callRawJson = (requestJson: string): string => {
    if (closed) {
      throw new NativeEngineError("invalid", "Native engine handle is closed.");
    }
    const reqBytes = UTF8_ENCODER.encode(requestJson);
    try {
      if (reqBytes.byteLength > MAX_ENGINE_WASM_REQUEST_JSON_BYTES) {
        throw new NativeEngineError(
          "invalid",
          `Engine request exceeds ${MAX_ENGINE_WASM_REQUEST_JSON_BYTES} bytes.`,
        );
      }
      outPtr[0] = 0n;
      outLen[0] = 0n;
      guard?.clearError();
      const status = library.symbols.tearleads_native_engine_call(
        handle,
        ptr(reqBytes),
        BigInt(reqBytes.byteLength),
        ptr(outPtr),
        ptr(outLen),
      );
      if (status !== 0) {
        throw toNativeError(
          library,
          outPtr[0] ?? 0n,
          outLen[0] ?? 0n,
          "Native engine command failed.",
          guard,
        );
      }
      const respBytes = takeNativeOutputBytes(
        library,
        outPtr[0] ?? 0n,
        outLen[0] ?? 0n,
      );
      try {
        return decodeNativeUtf8(respBytes);
      } finally {
        respBytes.fill(0);
      }
    } finally {
      reqBytes.fill(0);
    }
  };

  const callJson = (
    method: string,
    params: Record<string, unknown> = {},
  ): Record<string, unknown> => {
    const raw = callRawJson(JSON.stringify({ method, params }));
    const parsed: unknown = JSON.parse(raw);
    return unwrapWithGuard(parsed, guard);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      library.symbols.tearleads_native_engine_close(handle);
    } finally {
      guard?.close();
    }
  };

  installInitialBlobKey(callJson, close, options);

  const domain = createEngineDomainMethods(callJson, runtimePeerSeed);
  const sync = createEngineWasmSyncMethods(callJson, runtimePeerSeed);
  return {
    ...domain,
    ...sync,
    callRawJson,
    close,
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
