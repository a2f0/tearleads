import type { Pointer } from "bun:ffi";
import * as wasmEntry from "@tearleads/core/wasm";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
} from "../nativeLibrary";
import type { CoreWasmTransport } from "../transport";
import {
  callNativeOutput,
  createNativeOutputSlots,
  NativeKindError,
  nativeKindErrorReader,
  nativeSliceArgs,
} from "./nativeCall";

const NATIVE_CORE_ERROR_KINDS = [
  "rpc",
  "invalid",
  "unavailable",
  "panic",
] as const;
export type NativeCoreErrorKind = (typeof NATIVE_CORE_ERROR_KINDS)[number];

export class NativeCoreError extends NativeKindError<NativeCoreErrorKind> {
  constructor(kind: NativeCoreErrorKind, message: string) {
    super("NativeCoreError", kind, message);
  }
}

const toNativeCoreError = nativeKindErrorReader(
  NativeCoreError,
  NATIVE_CORE_ERROR_KINDS,
  "rpc",
);

const NATIVE_BULK_CRYPTO_ERROR_KINDS = [
  "invalid",
  "crypto",
  "busy",
  "storage_full",
  "unavailable",
  "io",
  "panic",
] as const;
export type NativeBulkCryptoErrorKind =
  (typeof NATIVE_BULK_CRYPTO_ERROR_KINDS)[number];

export class NativeBulkCryptoError extends NativeKindError<NativeBulkCryptoErrorKind> {
  constructor(kind: NativeBulkCryptoErrorKind, message: string) {
    super("NativeBulkCryptoError", kind, message);
  }
}

const toNativeBulkCryptoError = nativeKindErrorReader(
  NativeBulkCryptoError,
  NATIVE_BULK_CRYPTO_ERROR_KINDS,
  "crypto",
);

// Reused across synchronous bulk-crypto FFI calls only; do not share if async.
const BULK_CRYPTO_SLOTS = createNativeOutputSlots();

function callNativeBulkCryptoOutput(
  invoke: (
    symbols: NativeLibrary["symbols"],
    outPtrArg: Pointer,
    outLenArg: Pointer,
  ) => number,
  fallbackMessage: string,
): Uint8Array<ArrayBuffer> {
  const library = loadNativeLibrary();
  return callNativeOutput({
    invoke: (outPtrArg, outLenArg) =>
      invoke(library.symbols, outPtrArg, outLenArg),
    library,
    slots: BULK_CRYPTO_SLOTS,
    toError: toNativeBulkCryptoError(fallbackMessage),
  });
}

/**
 * Creates a synchronous {@link CoreWasmTransport} backed directly by the
 * native `tearleads-native` shared library (`tearleads_ffi::dispatch_owned_bytes`),
 * avoiding WebAssembly compilation and linear-memory copying on Bun hosts.
 */
export function createNativeCoreTransport(): CoreWasmTransport {
  const library = loadNativeLibrary();
  // Reused across synchronous FFI calls only; do not share if dispatch becomes async.
  const slots = createNativeOutputSlots();
  const call = (
    invoke: (outPtrArg: Pointer, outLenArg: Pointer) => number,
    fallbackMessage: string,
  ) =>
    callNativeOutput({
      invoke,
      library,
      slots,
      toError: toNativeCoreError(fallbackMessage),
    });

  return {
    dispatch(requestBytes) {
      return call(
        (outPtrArg, outLenArg) =>
          library.symbols.tearleads_native_dispatch_rpc(
            ...nativeSliceArgs(requestBytes),
            outPtrArg,
            outLenArg,
          ),
        "Native Tearleads RPC dispatch failed.",
      );
    },
    coreVersion() {
      return decodeNativeUtf8(
        call(
          (outPtrArg, outLenArg) =>
            library.symbols.tearleads_native_core_version(outPtrArg, outLenArg),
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

interface NativeAeadContext {
  readonly aad: Uint8Array;
  readonly iv: Uint8Array;
  readonly key: Uint8Array;
}

export interface NativeAeadSealInput extends NativeAeadContext {
  readonly plaintext: Uint8Array;
}

export interface NativeAeadOpenInput extends NativeAeadContext {
  readonly ciphertext: Uint8Array;
}

function callNativeAead(
  symbol: "tearleads_native_aead_open" | "tearleads_native_aead_seal",
  { aad, iv, key }: NativeAeadContext,
  text: Uint8Array,
  fallbackMessage: string,
): Uint8Array<ArrayBuffer> {
  return callNativeBulkCryptoOutput(
    (symbols, outPtrArg, outLenArg) =>
      symbols[symbol](
        ...nativeSliceArgs(key),
        ...nativeSliceArgs(iv),
        ...nativeSliceArgs(aad),
        ...nativeSliceArgs(text),
        outPtrArg,
        outLenArg,
      ),
    fallbackMessage,
  );
}

/** Seals `plaintext` using native hardware-accelerated Rust AES-256-GCM. */
export function nativeAes256GcmSeal(
  input: NativeAeadSealInput,
): Uint8Array<ArrayBuffer> {
  return callNativeAead(
    "tearleads_native_aead_seal",
    input,
    input.plaintext,
    "Native AES-256-GCM seal failed.",
  );
}

/** Opens and authenticates `ciphertext` using native Rust AES-256-GCM. */
export function nativeAes256GcmOpen(
  input: NativeAeadOpenInput,
): Uint8Array<ArrayBuffer> {
  return callNativeAead(
    "tearleads_native_aead_open",
    input,
    input.ciphertext,
    "Native AES-256-GCM open failed.",
  );
}

interface NativeBackupChunkContext {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: Uint8Array;
}

export interface NativeBackupChunkSealInput extends NativeBackupChunkContext {
  readonly plaintext: Uint8Array;
}

export interface NativeBackupChunkOpenInput extends NativeBackupChunkContext {
  readonly ciphertext: Uint8Array;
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

function callNativeBackupChunk(
  symbol:
    | "tearleads_native_backup_chunk_open"
    | "tearleads_native_backup_chunk_seal",
  chunk: NativeBackupChunkContext,
  text: Uint8Array,
  fallbackMessage: string,
): Uint8Array<ArrayBuffer> {
  assertValidChunkIndex(chunk.chunkIndex);
  return callNativeBulkCryptoOutput(
    (symbols, outPtrArg, outLenArg) =>
      symbols[symbol](
        ...nativeSliceArgs(chunk.key),
        ...nativeSliceArgs(chunk.baseIv),
        chunk.chunkIndex,
        ...nativeSliceArgs(chunk.fileHeaderBytes),
        ...nativeSliceArgs(chunk.chunkHeaderBytes),
        ...nativeSliceArgs(text),
        outPtrArg,
        outLenArg,
      ),
    fallbackMessage,
  );
}

/** Seals one `.tbu` v19 backup chunk directly in native Rust. */
export function nativeSealBackupChunk(
  input: NativeBackupChunkSealInput,
): Uint8Array<ArrayBuffer> {
  return callNativeBackupChunk(
    "tearleads_native_backup_chunk_seal",
    input,
    input.plaintext,
    "Native backup chunk seal failed.",
  );
}

/** Opens and authenticates one `.tbu` v19 backup chunk directly in native Rust. */
export function nativeOpenBackupChunk(
  input: NativeBackupChunkOpenInput,
): Uint8Array<ArrayBuffer> {
  return callNativeBackupChunk(
    "tearleads_native_backup_chunk_open",
    input,
    input.ciphertext,
    "Native backup chunk open failed.",
  );
}
