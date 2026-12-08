import { dlopen, FFIType, type Pointer, ptr, toArrayBuffer } from "bun:ffi";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const EXPECTED_NATIVE_ABI_VERSION = 3;
const UTF8_DECODER = new TextDecoder();

const NATIVE_SYMBOLS = {
  tearleads_native_abi_version: {
    args: [],
    returns: FFIType.u32,
  },
  tearleads_native_free: {
    args: [FFIType.u64, FFIType.u64],
    returns: FFIType.void,
  },
  tearleads_native_core_version: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  tearleads_native_dispatch_rpc: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  tearleads_native_aead_seal: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_aead_open: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_backup_chunk_seal: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_backup_chunk_open: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_keychain_get: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_keychain_set: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_keychain_delete: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_sqlite_open_memory: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  tearleads_native_sqlite_open_persistent: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  tearleads_native_sqlite_exec: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  tearleads_native_sqlite_close: {
    args: [FFIType.u64],
    returns: FFIType.i32,
  },
} as const;

export type NativeLibrary = ReturnType<typeof dlopen<typeof NATIVE_SYMBOLS>>;

let cachedLibrary: NativeLibrary | undefined;

function nativeLibraryFileName(): string {
  switch (process.platform) {
    case "darwin":
      return "libtearleads_native.dylib";
    case "win32":
      return "tearleads_native.dll";
    default:
      return "libtearleads_native.so";
  }
}

function resolveNativeLibraryPath(): string {
  return fileURLToPath(
    new URL(`../pkg/native/${nativeLibraryFileName()}`, import.meta.url),
  );
}

export function loadNativeLibrary(): NativeLibrary {
  if (cachedLibrary) return cachedLibrary;
  const libraryPath = resolveNativeLibraryPath();
  if (!existsSync(libraryPath)) {
    throw new Error(
      `Native Tearleads library not found at ${libraryPath}. Run \`bun run --filter=@tearleads/core build\` to compile it.`,
    );
  }
  const library = dlopen(libraryPath, NATIVE_SYMBOLS);
  const abiVersion = library.symbols.tearleads_native_abi_version();
  if (abiVersion !== EXPECTED_NATIVE_ABI_VERSION) {
    library.close();
    throw new Error(
      `Unsupported tearleads-native ABI version ${abiVersion} at ${libraryPath} (expected ${EXPECTED_NATIVE_ABI_VERSION}). Rebuild \`@tearleads/core\`.`,
    );
  }
  cachedLibrary = library;
  return library;
}

export function nativeSlicePtr(bytes: Uint8Array): Pointer | null {
  return bytes.byteLength === 0 ? null : ptr(bytes);
}

export function takeNativeOutputBytes(
  library: NativeLibrary,
  ptrAddr: bigint,
  byteLength: bigint,
): Uint8Array<ArrayBuffer> {
  if (ptrAddr === 0n || byteLength === 0n) {
    return new Uint8Array(0);
  }
  const length = Number(byteLength);
  try {
    return new Uint8Array(toArrayBuffer(ptrAddr, 0, length)).slice();
  } finally {
    library.symbols.tearleads_native_free(ptrAddr, byteLength);
  }
}

export function decodeNativeUtf8(bytes: Uint8Array): string {
  return bytes.byteLength === 0 ? "" : UTF8_DECODER.decode(bytes);
}

export interface NativeErrorEnvelope {
  readonly kind: string;
  readonly message: string;
  readonly sqliteMessage: string | undefined;
}

export function parseNativeErrorEnvelope(
  bytes: Uint8Array,
  fallbackMessage: string,
  fallbackKind = "sqlite",
): NativeErrorEnvelope {
  if (bytes.byteLength === 0) {
    return {
      kind: fallbackKind,
      message: fallbackMessage,
      sqliteMessage: undefined,
    };
  }
  try {
    const parsed: unknown = JSON.parse(decodeNativeUtf8(bytes));
    if (typeof parsed === "object" && parsed !== null) {
      const kind = Reflect.get(parsed, "kind");
      const message = Reflect.get(parsed, "message");
      const sqliteMessage = Reflect.get(parsed, "sqliteMessage");
      return {
        kind: typeof kind === "string" ? kind : fallbackKind,
        message: typeof message === "string" ? message : fallbackMessage,
        sqliteMessage:
          typeof sqliteMessage === "string" ? sqliteMessage : undefined,
      };
    }
  } catch {
    // Fall through to raw UTF-8 fallback.
  }
  return {
    kind: fallbackKind,
    message: decodeNativeUtf8(bytes) || fallbackMessage,
    sqliteMessage: undefined,
  };
}
