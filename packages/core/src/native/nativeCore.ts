import { type Pointer, ptr } from "bun:ffi";
import * as wasmEntry from "@tearleads/core/wasm";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
  nativeSlicePtr,
  parseNativeErrorEnvelope,
  takeNativeOutputBytes,
} from "../nativeLibrary";
import type { CoreWasmTransport } from "../transport";

export type NativeCoreErrorKind = "rpc" | "invalid" | "unavailable" | "panic";

function normalizeCoreErrorKind(kind: string): NativeCoreErrorKind {
  switch (kind) {
    case "rpc":
    case "invalid":
    case "unavailable":
    case "panic":
      return kind;
    default:
      return "rpc";
  }
}

export class NativeCoreError extends Error {
  readonly kind: NativeCoreErrorKind;

  constructor(kind: NativeCoreErrorKind, message: string) {
    super(message);
    this.name = "NativeCoreError";
    this.kind = kind;
  }
}

function throwNativeCoreError(
  library: NativeLibrary,
  errPtr: bigint,
  errLen: bigint,
  fallbackMessage: string,
): never {
  const bytes = takeNativeOutputBytes(library, errPtr, errLen);
  const envelope = parseNativeErrorEnvelope(bytes, fallbackMessage, "rpc");
  throw new NativeCoreError(
    normalizeCoreErrorKind(envelope.kind),
    envelope.message,
  );
}

export type NativeBulkCryptoErrorKind =
  | "invalid"
  | "crypto"
  | "busy"
  | "storage_full"
  | "unavailable"
  | "io"
  | "panic";

function normalizeBulkCryptoErrorKind(kind: string): NativeBulkCryptoErrorKind {
  switch (kind) {
    case "invalid":
    case "crypto":
    case "busy":
    case "storage_full":
    case "unavailable":
    case "io":
    case "panic":
      return kind;
    default:
      return "crypto";
  }
}

export class NativeBulkCryptoError extends Error {
  readonly kind: NativeBulkCryptoErrorKind;

  constructor(kind: NativeBulkCryptoErrorKind, message: string) {
    super(message);
    this.name = "NativeBulkCryptoError";
    this.kind = kind;
  }
}

function throwNativeBulkCryptoError(
  library: NativeLibrary,
  errPtr: bigint,
  errLen: bigint,
  fallbackMessage: string,
): never {
  const bytes = takeNativeOutputBytes(library, errPtr, errLen);
  const envelope = parseNativeErrorEnvelope(bytes, fallbackMessage, "crypto");
  throw new NativeBulkCryptoError(
    normalizeBulkCryptoErrorKind(envelope.kind),
    envelope.message,
  );
}

type NativeErrorThrower = (
  library: NativeLibrary,
  errPtr: bigint,
  errLen: bigint,
  fallbackMessage: string,
) => never;

function callNativeOutput(
  library: NativeLibrary,
  outPtr: BigUint64Array,
  outLen: BigUint64Array,
  invoke: (outPtrArg: Pointer, outLenArg: Pointer) => number,
  onError: NativeErrorThrower,
  fallbackMessage: string,
): Uint8Array<ArrayBuffer> {
  outPtr[0] = 0n;
  outLen[0] = 0n;
  const rc = invoke(ptr(outPtr), ptr(outLen));
  const addr = outPtr[0] ?? 0n;
  const len = outLen[0] ?? 0n;
  if (rc !== 0) {
    onError(library, addr, len, fallbackMessage);
  }
  return takeNativeOutputBytes(library, addr, len);
}

// Reused across synchronous bulk-crypto FFI calls only; do not share if async.
const BULK_OUT_PTR = new BigUint64Array(1);
const BULK_OUT_LEN = new BigUint64Array(1);

function callNativeBulkCryptoOutput(
  invoke: (
    library: NativeLibrary,
    outPtrArg: Pointer,
    outLenArg: Pointer,
  ) => number,
  fallbackMessage: string,
): Uint8Array<ArrayBuffer> {
  const library = loadNativeLibrary();
  return callNativeOutput(
    library,
    BULK_OUT_PTR,
    BULK_OUT_LEN,
    (outPtrArg, outLenArg) => invoke(library, outPtrArg, outLenArg),
    throwNativeBulkCryptoError,
    fallbackMessage,
  );
}

/**
 * Creates a synchronous {@link CoreWasmTransport} backed directly by the
 * native `tearleads-native` shared library (`tearleads_ffi::dispatch_owned_bytes`),
 * avoiding WebAssembly compilation and linear-memory copying on Bun hosts.
 */
export function createNativeCoreTransport(): CoreWasmTransport {
  const library = loadNativeLibrary();
  // Reused across synchronous FFI calls only; do not share if dispatch becomes async.
  const outPtr = new BigUint64Array(1);
  const outLen = new BigUint64Array(1);

  return {
    dispatch(requestBytes) {
      return callNativeOutput(
        library,
        outPtr,
        outLen,
        (outPtrArg, outLenArg) =>
          library.symbols.tearleads_native_dispatch_rpc(
            nativeSlicePtr(requestBytes),
            BigInt(requestBytes.byteLength),
            outPtrArg,
            outLenArg,
          ),
        throwNativeCoreError,
        "Native Tearleads RPC dispatch failed.",
      );
    },
    coreVersion() {
      return decodeNativeUtf8(
        callNativeOutput(
          library,
          outPtr,
          outLen,
          (outPtrArg, outLenArg) =>
            library.symbols.tearleads_native_core_version(outPtrArg, outLenArg),
          throwNativeCoreError,
          "Failed to read native Tearleads core version.",
        ),
      );
    },
  };
}

let installedTransport: CoreWasmTransport | undefined;
let installedOverrideToken: unknown;

function applyDefaultTransportOverride(
  transport: CoreWasmTransport | undefined,
  token?: unknown,
): unknown {
  const setter: unknown = Reflect.get(
    wasmEntry,
    "setDefaultCoreTransportOverride",
  );
  if (typeof setter !== "function") {
    throw new NativeCoreError(
      "unavailable",
      "Loaded @tearleads/core/wasm module does not support native transport override.",
    );
  }
  return setter(transport, token);
}

/**
 * Installs the native Rust RPC transport as the process-wide backing transport
 * for `@tearleads/core/wasm`'s `defaultCoreTransport`. Idempotent; safe to call
 * before any `@tearleads/core` RPC so the inline WASM module is never decoded
 * or compiled.
 */
export function installNativeCoreTransport(): void {
  if (installedTransport !== undefined) return;
  const transport = createNativeCoreTransport();
  installedOverrideToken = applyDefaultTransportOverride(transport);
  installedTransport = transport;
}

/** Removes an installed native transport override (primarily for tests). */
export function uninstallNativeCoreTransport(): void {
  if (installedTransport === undefined) return;
  applyDefaultTransportOverride(undefined, installedOverrideToken);
  installedOverrideToken = undefined;
  installedTransport = undefined;
}

/** Whether the native Rust RPC transport override is currently active. */
export function isNativeCoreTransportInstalled(): boolean {
  return installedTransport !== undefined;
}

export interface NativeAeadSealInput {
  readonly aad: Uint8Array;
  readonly iv: Uint8Array;
  readonly key: Uint8Array;
  readonly plaintext: Uint8Array;
}

export interface NativeAeadOpenInput {
  readonly aad: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly iv: Uint8Array;
  readonly key: Uint8Array;
}

/** Seals `plaintext` using native hardware-accelerated Rust AES-256-GCM. */
export function nativeAes256GcmSeal(
  input: NativeAeadSealInput,
): Uint8Array<ArrayBuffer> {
  return callNativeBulkCryptoOutput(
    (library, outPtrArg, outLenArg) =>
      library.symbols.tearleads_native_aead_seal(
        nativeSlicePtr(input.key),
        BigInt(input.key.byteLength),
        nativeSlicePtr(input.iv),
        BigInt(input.iv.byteLength),
        nativeSlicePtr(input.aad),
        BigInt(input.aad.byteLength),
        nativeSlicePtr(input.plaintext),
        BigInt(input.plaintext.byteLength),
        outPtrArg,
        outLenArg,
      ),
    "Native AES-256-GCM seal failed.",
  );
}

/** Opens and authenticates `ciphertext` using native Rust AES-256-GCM. */
export function nativeAes256GcmOpen(
  input: NativeAeadOpenInput,
): Uint8Array<ArrayBuffer> {
  return callNativeBulkCryptoOutput(
    (library, outPtrArg, outLenArg) =>
      library.symbols.tearleads_native_aead_open(
        nativeSlicePtr(input.key),
        BigInt(input.key.byteLength),
        nativeSlicePtr(input.iv),
        BigInt(input.iv.byteLength),
        nativeSlicePtr(input.aad),
        BigInt(input.aad.byteLength),
        nativeSlicePtr(input.ciphertext),
        BigInt(input.ciphertext.byteLength),
        outPtrArg,
        outLenArg,
      ),
    "Native AES-256-GCM open failed.",
  );
}

export interface NativeBackupChunkSealInput {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: Uint8Array;
  readonly plaintext: Uint8Array;
}

export interface NativeBackupChunkOpenInput {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly ciphertext: Uint8Array;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: Uint8Array;
}

function assertValidChunkIndex(chunkIndex: number): void {
  if (
    !Number.isInteger(chunkIndex) ||
    chunkIndex < 0 ||
    chunkIndex > 0xffff_ffff
  ) {
    throw new NativeBulkCryptoError(
      "invalid",
      `Backup chunkIndex must be an unsigned 32-bit integer, got ${chunkIndex}.`,
    );
  }
}

/** Seals one `.tbu` v19 backup chunk directly in native Rust. */
export function nativeSealBackupChunk(
  input: NativeBackupChunkSealInput,
): Uint8Array<ArrayBuffer> {
  assertValidChunkIndex(input.chunkIndex);
  return callNativeBulkCryptoOutput(
    (library, outPtrArg, outLenArg) =>
      library.symbols.tearleads_native_backup_chunk_seal(
        nativeSlicePtr(input.key),
        BigInt(input.key.byteLength),
        nativeSlicePtr(input.baseIv),
        BigInt(input.baseIv.byteLength),
        input.chunkIndex,
        nativeSlicePtr(input.fileHeaderBytes),
        BigInt(input.fileHeaderBytes.byteLength),
        nativeSlicePtr(input.chunkHeaderBytes),
        BigInt(input.chunkHeaderBytes.byteLength),
        nativeSlicePtr(input.plaintext),
        BigInt(input.plaintext.byteLength),
        outPtrArg,
        outLenArg,
      ),
    "Native backup chunk seal failed.",
  );
}

/** Opens and authenticates one `.tbu` v19 backup chunk directly in native Rust. */
export function nativeOpenBackupChunk(
  input: NativeBackupChunkOpenInput,
): Uint8Array<ArrayBuffer> {
  assertValidChunkIndex(input.chunkIndex);
  return callNativeBulkCryptoOutput(
    (library, outPtrArg, outLenArg) =>
      library.symbols.tearleads_native_backup_chunk_open(
        nativeSlicePtr(input.key),
        BigInt(input.key.byteLength),
        nativeSlicePtr(input.baseIv),
        BigInt(input.baseIv.byteLength),
        input.chunkIndex,
        nativeSlicePtr(input.fileHeaderBytes),
        BigInt(input.fileHeaderBytes.byteLength),
        nativeSlicePtr(input.chunkHeaderBytes),
        BigInt(input.chunkHeaderBytes.byteLength),
        nativeSlicePtr(input.ciphertext),
        BigInt(input.ciphertext.byteLength),
        outPtrArg,
        outLenArg,
      ),
    "Native backup chunk open failed.",
  );
}
