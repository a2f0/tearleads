import { FFIType, JSCallback, type Pointer, ptr } from "bun:ffi";
import {
  type NativeLibrary,
  nativeSlicePtr,
  parseNativeErrorEnvelope,
  takeNativeOutputBytes,
} from "../nativeLibrary";

/** A native failure, told apart by the kind that Rust gave it. */
export class NativeKindError<Kind extends string> extends Error {
  readonly kind: Kind;

  constructor(name: string, kind: Kind, message: string) {
    super(message);
    this.name = name;
    this.kind = kind;
  }
}

/** The kind among `kinds` that Rust named, or `fallback` for one it lacks. */
export function readNativeErrorKind<Kind extends string>(
  kinds: ReadonlyArray<Kind>,
  kind: string,
  fallback: Kind,
): Kind {
  return kinds.find((known) => known === kind) ?? fallback;
}

/**
 * Turns the envelope of a failed call into the `NativeError` of a module. An
 * empty envelope gives the `fallbackMessage` of the call.
 */
export function nativeKindErrorReader<Kind extends string>(
  NativeError: new (kind: Kind, message: string) => Error,
  kinds: ReadonlyArray<Kind>,
  fallbackKind: Kind,
): (fallbackMessage: string) => (envelopeBytes: Uint8Array) => Error {
  return (fallbackMessage) => (envelopeBytes) => {
    const { kind, message } = parseNativeErrorEnvelope(
      envelopeBytes,
      fallbackMessage,
      fallbackKind,
    );
    return new NativeError(
      readNativeErrorKind(kinds, kind, fallbackKind),
      message,
    );
  };
}

/**
 * Where a native call leaves its bytes: their address and their length. One
 * pair may serve many calls as long as each finishes before the next starts.
 */
export interface NativeOutputSlots {
  readonly len: BigUint64Array;
  readonly ptr: BigUint64Array;
}

export function createNativeOutputSlots(): NativeOutputSlots {
  return { len: new BigUint64Array(1), ptr: new BigUint64Array(1) };
}

/** A byte slice as the two arguments a native call takes for it. */
export function nativeSliceArgs(
  bytes: Uint8Array,
): [pointer: Pointer | null, byteLength: bigint] {
  return [nativeSlicePtr(bytes), BigInt(bytes.byteLength)];
}

/**
 * Runs one native call and takes ownership of the bytes it returns, which are
 * its result, or the error envelope when the call reports a failure.
 */
export function callNativeOutput(params: {
  readonly invoke: (outPtr: Pointer, outLen: Pointer) => number;
  readonly library: NativeLibrary;
  readonly slots: NativeOutputSlots;
  readonly toError: (envelopeBytes: Uint8Array) => Error;
}): Uint8Array<ArrayBuffer> {
  const { library, slots } = params;
  slots.ptr[0] = 0n;
  slots.len[0] = 0n;
  const status = params.invoke(ptr(slots.ptr), ptr(slots.len));
  const bytes = takeNativeOutputBytes(
    library,
    slots.ptr[0] ?? 0n,
    slots.len[0] ?? 0n,
  );
  if (status !== 0) {
    throw params.toError(bytes);
  }
  return bytes;
}

/** Runs a native call that opens a handle, and returns the handle. */
export function openNativeHandle(params: {
  readonly invoke: (
    outHandle: Pointer,
    outErrPtr: Pointer,
    outErrLen: Pointer,
  ) => number;
  readonly library: NativeLibrary;
  readonly toError: (envelopeBytes: Uint8Array) => Error;
}): bigint {
  const outHandle = new BigUint64Array(1);
  const slots = createNativeOutputSlots();
  const status = params.invoke(ptr(outHandle), ptr(slots.ptr), ptr(slots.len));
  if (status !== 0) {
    throw params.toError(
      takeNativeOutputBytes(
        params.library,
        slots.ptr[0] ?? 0n,
        slots.len[0] ?? 0n,
      ),
    );
  }
  return outHandle[0] ?? 0n;
}

/** A write guard as native code calls it, and what it threw there. */
export interface NativeWriteGuard {
  readonly addr: bigint;
  clearError(): void;
  close(): void;
  takeError(): unknown;
}

/**
 * Lets native code ask `assertWritable` before each write. An exception cannot
 * cross the boundary, so the first one is kept for the caller to throw.
 */
export function createNativeWriteGuard(
  assertWritable: (() => void) | undefined,
  allocationError: () => Error,
): NativeWriteGuard | undefined {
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
    throw allocationError();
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
