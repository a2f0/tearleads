import { type Pointer, ptr } from "bun:ffi";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
} from "../nativeLibrary";
import {
  callNativeOutput,
  createNativeOutputSlots,
  NativeKindError,
  nativeKindErrorReader,
  nativeSliceArgs,
} from "./nativeCall";

const UTF8_ENCODER = new TextEncoder();

const NATIVE_KEYCHAIN_ERROR_KINDS = [
  "locked",
  "unavailable",
  "invalid",
  "keychain",
  "panic",
] as const;
export type NativeKeychainErrorKind =
  (typeof NATIVE_KEYCHAIN_ERROR_KINDS)[number];

export class NativeKeychainError extends NativeKindError<NativeKeychainErrorKind> {
  constructor(kind: NativeKeychainErrorKind, message: string) {
    super("NativeKeychainError", kind, message);
  }
}

const toNativeKeychainError = nativeKindErrorReader(
  NativeKeychainError,
  NATIVE_KEYCHAIN_ERROR_KINDS,
  "keychain",
);

/** Injectable OS credential store seam backed by `@tearleads/core/native`. */
export interface NativeKeychainBackend {
  delete(service: string, account: string): boolean;
  get(service: string, account: string): string | null;
  set(service: string, account: string, secret: string): void;
}

/** Runs one native keychain call about the item of `service` and `account`. */
function callNativeKeychain(
  service: string,
  account: string,
  invoke: (
    symbols: NativeLibrary["symbols"],
    item: readonly [
      ...service: ReturnType<typeof nativeSliceArgs>,
      ...account: ReturnType<typeof nativeSliceArgs>,
    ],
    outPtr: Pointer,
    outLen: Pointer,
  ) => number,
  fallbackMessage: string,
): Uint8Array<ArrayBuffer> {
  const library = loadNativeLibrary();
  const serviceBytes = UTF8_ENCODER.encode(service);
  const accountBytes = UTF8_ENCODER.encode(account);
  return callNativeOutput({
    invoke: (outPtr, outLen) =>
      invoke(
        library.symbols,
        [...nativeSliceArgs(serviceBytes), ...nativeSliceArgs(accountBytes)],
        outPtr,
        outLen,
      ),
    library,
    slots: createNativeOutputSlots(),
    toError: toNativeKeychainError(fallbackMessage),
  });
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
  const outFound = new Uint8Array(1);
  const secretBytes = callNativeKeychain(
    service,
    account,
    (symbols, item, outPtr, outLen) =>
      symbols.tearleads_native_keychain_get(
        ...item,
        ptr(outFound),
        outPtr,
        outLen,
      ),
    "Failed to read secret from native OS keychain.",
  );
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
  const secretBytes = UTF8_ENCODER.encode(secret);
  try {
    callNativeKeychain(
      service,
      account,
      (symbols, item, outPtr, outLen) =>
        symbols.tearleads_native_keychain_set(
          ...item,
          ...nativeSliceArgs(secretBytes),
          outPtr,
          outLen,
        ),
      "Failed to save secret in native OS keychain.",
    );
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
  const outDeleted = new Uint8Array(1);
  callNativeKeychain(
    service,
    account,
    (symbols, item, outPtr, outLen) =>
      symbols.tearleads_native_keychain_delete(
        ...item,
        ptr(outDeleted),
        outPtr,
        outLen,
      ),
    "Failed to delete secret from native OS keychain.",
  );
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
