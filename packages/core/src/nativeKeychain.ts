import { ptr } from "bun:ffi";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
  nativeSlicePtr,
  parseNativeErrorEnvelope,
  takeNativeOutputBytes,
} from "./nativeLibrary";

const UTF8_ENCODER = new TextEncoder();

export type NativeKeychainErrorKind =
  | "locked"
  | "unavailable"
  | "invalid"
  | "keychain"
  | "panic";

function normalizeKeychainErrorKind(kind: string): NativeKeychainErrorKind {
  switch (kind) {
    case "locked":
    case "unavailable":
    case "invalid":
    case "keychain":
    case "panic":
      return kind;
    default:
      return "keychain";
  }
}

export class NativeKeychainError extends Error {
  readonly kind: NativeKeychainErrorKind;

  constructor(kind: NativeKeychainErrorKind, message: string) {
    super(message);
    this.name = "NativeKeychainError";
    this.kind = kind;
  }
}

/** Injectable OS credential store seam backed by `@tearleads/core/native`. */
export interface NativeKeychainBackend {
  delete(service: string, account: string): boolean;
  get(service: string, account: string): string | null;
  set(service: string, account: string, secret: string): void;
}

function throwNativeKeychainError(
  library: NativeLibrary,
  errPtr: bigint,
  errLen: bigint,
  fallbackMessage: string,
): never {
  const bytes = takeNativeOutputBytes(library, errPtr, errLen);
  const envelope = parseNativeErrorEnvelope(bytes, fallbackMessage, "keychain");
  throw new NativeKeychainError(
    normalizeKeychainErrorKind(envelope.kind),
    envelope.message,
  );
}

/**
 * Reads a generic password secret from the native OS keychain (macOS
 * Security.framework, Linux pure-Rust D-Bus Secret Service, or Windows
 * Credential Manager). Returns `null` when no matching item exists.
 */
export function nativeKeychainGet(
  service: string,
  account: string,
): string | null {
  const library = loadNativeLibrary();
  const serviceBytes = UTF8_ENCODER.encode(service);
  const accountBytes = UTF8_ENCODER.encode(account);
  const outFound = new Uint8Array(1);
  const outPtr = new BigUint64Array(1);
  const outLen = new BigUint64Array(1);

  const rc = library.symbols.tearleads_native_keychain_get(
    nativeSlicePtr(serviceBytes),
    BigInt(serviceBytes.byteLength),
    nativeSlicePtr(accountBytes),
    BigInt(accountBytes.byteLength),
    ptr(outFound),
    ptr(outPtr),
    ptr(outLen),
  );
  const addr = outPtr[0] ?? 0n;
  const len = outLen[0] ?? 0n;
  if (rc !== 0) {
    throwNativeKeychainError(
      library,
      addr,
      len,
      "Failed to read secret from native OS keychain.",
    );
  }
  const secretBytes = takeNativeOutputBytes(library, addr, len);
  if (outFound[0] === 0) {
    secretBytes.fill(0);
    return null;
  }
  try {
    return decodeNativeUtf8(secretBytes);
  } finally {
    secretBytes.fill(0);
  }
}

/**
 * Stores or replaces a generic password secret in the native OS keychain.
 * Encoded UTF-8 secret bytes are zeroized before returning.
 */
export function nativeKeychainSet(
  service: string,
  account: string,
  secret: string,
): void {
  const library = loadNativeLibrary();
  const serviceBytes = UTF8_ENCODER.encode(service);
  const accountBytes = UTF8_ENCODER.encode(account);
  const secretBytes = UTF8_ENCODER.encode(secret);
  const outPtr = new BigUint64Array(1);
  const outLen = new BigUint64Array(1);

  try {
    const rc = library.symbols.tearleads_native_keychain_set(
      nativeSlicePtr(serviceBytes),
      BigInt(serviceBytes.byteLength),
      nativeSlicePtr(accountBytes),
      BigInt(accountBytes.byteLength),
      nativeSlicePtr(secretBytes),
      BigInt(secretBytes.byteLength),
      ptr(outPtr),
      ptr(outLen),
    );
    const addr = outPtr[0] ?? 0n;
    const len = outLen[0] ?? 0n;
    if (rc !== 0) {
      throwNativeKeychainError(
        library,
        addr,
        len,
        "Failed to save secret in native OS keychain.",
      );
    }
    takeNativeOutputBytes(library, addr, len);
  } finally {
    secretBytes.fill(0);
  }
}

/**
 * Deletes a generic password secret from the native OS keychain. Returns `true`
 * when a matching item was removed, or `false` if none existed.
 */
export function nativeKeychainDelete(
  service: string,
  account: string,
): boolean {
  const library = loadNativeLibrary();
  const serviceBytes = UTF8_ENCODER.encode(service);
  const accountBytes = UTF8_ENCODER.encode(account);
  const outDeleted = new Uint8Array(1);
  const outPtr = new BigUint64Array(1);
  const outLen = new BigUint64Array(1);

  const rc = library.symbols.tearleads_native_keychain_delete(
    nativeSlicePtr(serviceBytes),
    BigInt(serviceBytes.byteLength),
    nativeSlicePtr(accountBytes),
    BigInt(accountBytes.byteLength),
    ptr(outDeleted),
    ptr(outPtr),
    ptr(outLen),
  );
  const addr = outPtr[0] ?? 0n;
  const len = outLen[0] ?? 0n;
  if (rc !== 0) {
    throwNativeKeychainError(
      library,
      addr,
      len,
      "Failed to delete secret from native OS keychain.",
    );
  }
  takeNativeOutputBytes(library, addr, len);
  return outDeleted[0] !== 0;
}

/** Returns the default native OS keychain backend for this host. */
export function createNativeKeychainBackend(): NativeKeychainBackend {
  return {
    delete: nativeKeychainDelete,
    get: nativeKeychainGet,
    set: nativeKeychainSet,
  };
}
