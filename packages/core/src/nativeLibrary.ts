import { dlopen, type Pointer, ptr, toArrayBuffer } from "bun:ffi";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EXPECTED_NATIVE_ABI_VERSION,
  NATIVE_SYMBOLS,
} from "./generatedNativeAbi";

const UTF8_DECODER = new TextDecoder();

export type NativeLibrary = ReturnType<typeof dlopen<typeof NATIVE_SYMBOLS>>;

export const NATIVE_LIBRARY_PATH_ENV = "TEARLEADS_NATIVE_LIBRARY_PATH";

let cachedLibrary: NativeLibrary | undefined;
let cachedLibraryPath: string | undefined;
let overrideLibraryPath: string | null = null;

export function nativeLibraryFileName(): string {
  switch (process.platform) {
    case "darwin":
      return "libtearleads_native.dylib";
    case "win32":
      return "tearleads_native.dll";
    default:
      return "libtearleads_native.so";
  }
}

export function resolveNativeLibraryPath(): string {
  if (overrideLibraryPath) {
    return overrideLibraryPath;
  }
  const envOverride = process.env[NATIVE_LIBRARY_PATH_ENV]?.trim();
  if (envOverride) {
    return envOverride;
  }
  // Must stay directly under packages/core/src/ (one level beneath pkg/native/)
  // so packaged Electrobun bundles at Resources/app/bun/index.js also resolve
  // ../pkg/native/<lib> to Resources/app/pkg/native/<lib>.
  return fileURLToPath(
    new URL(`../pkg/native/${nativeLibraryFileName()}`, import.meta.url),
  );
}

export function setNativeLibraryPath(path: string | null): void {
  const normalized = path?.trim() || null;
  if (
    cachedLibrary &&
    cachedLibraryPath !== undefined &&
    normalized !== cachedLibraryPath
  ) {
    throw new Error(
      `Cannot change native Tearleads library path after loading ${cachedLibraryPath}.`,
    );
  }
  overrideLibraryPath = normalized;
}

export function isNativeLibraryAvailable(): boolean {
  if (cachedLibrary) return true;
  return existsSync(resolveNativeLibraryPath());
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
  cachedLibraryPath = libraryPath;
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
