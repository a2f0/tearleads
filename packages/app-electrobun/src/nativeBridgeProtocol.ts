export const ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY =
  "__TEARLEADS_ELECTROBUN_BRIDGE__";
export const ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER =
  "x-electrobun-bridge-token";
export const ELECTROBUN_NATIVE_BRIDGE_PREFIX = "/__electrobun/native/";

export const ELECTROBUN_NATIVE_ENGINE_PATH = "/__electrobun/native/engine";
export const ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH =
  "/__electrobun/native/keystore/ensure";
export const ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH =
  "/__electrobun/native/keystore/wrap";
export const ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH =
  "/__electrobun/native/keystore/unwrap";
export const ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH =
  "/__electrobun/native/keystore/delete";
export const ELECTROBUN_NATIVE_SQLITE_PATH = "/__electrobun/native/sqlite";
export const ELECTROBUN_NATIVE_BLOB_STAT_PATH =
  "/__electrobun/native/blobs/stat";
export const ELECTROBUN_NATIVE_BLOB_READ_PATH =
  "/__electrobun/native/blobs/read";
export const ELECTROBUN_NATIVE_BLOB_WRITE_PATH =
  "/__electrobun/native/blobs/write";
export const ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH =
  "/__electrobun/native/blobs/write-begin";
export const ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH =
  "/__electrobun/native/blobs/write-chunk";
export const ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH =
  "/__electrobun/native/blobs/write-commit";
export const ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH =
  "/__electrobun/native/blobs/write-abort";
export const ELECTROBUN_NATIVE_BLOB_DELETE_PATH =
  "/__electrobun/native/blobs/delete";
export const ELECTROBUN_NATIVE_STORAGE_WIPE_PATH =
  "/__electrobun/native/storage/wipe";

export const ELECTROBUN_BLOB_NAMESPACE_HEADER = "x-electrobun-blob-namespace";
export const ELECTROBUN_BLOB_KEY_HEADER = "x-electrobun-blob-key";
export const ELECTROBUN_BLOB_UPLOAD_ID_HEADER = "x-electrobun-blob-upload-id";
export const ELECTROBUN_BLOB_TOTAL_LENGTH_HEADER =
  "x-electrobun-blob-total-length";

const BRIDGE_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;
const ALLOWED_ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:\d+$/u;

export interface ElectrobunNativeBridgeConfig {
  readonly nativeKeystore: boolean;
  readonly nativeStorage: boolean;
  readonly token: string;
}

/**
 * Generates an Electrobun `BrowserWindow` preload script that installs the
 * per-launch bridge config directly inside the app's WebView before page
 * modules execute, gated to `allowedOrigin` and never served over HTTP.
 */
export function createNativeBridgePreloadScript(
  config: ElectrobunNativeBridgeConfig,
  allowedOrigin: string,
): string {
  if (!BRIDGE_TOKEN_PATTERN.test(config.token)) {
    throw new Error("Native bridge token must be a 64-character hex string.");
  }
  if (!ALLOWED_ORIGIN_PATTERN.test(allowedOrigin)) {
    throw new Error(`Invalid native bridge origin: ${allowedOrigin}`);
  }
  const serializedConfig = JSON.stringify({
    nativeKeystore: config.nativeKeystore,
    nativeStorage: config.nativeStorage,
    token: config.token,
  });
  const serializedOrigin = JSON.stringify(allowedOrigin);
  const serializedKey = JSON.stringify(ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY);
  return `(() => {
  if (typeof globalThis.location !== "object" || globalThis.location === null || globalThis.location.origin !== ${serializedOrigin}) {
    return;
  }
  if (Object.prototype.hasOwnProperty.call(globalThis, ${serializedKey})) {
    return;
  }
  Object.defineProperty(globalThis, ${serializedKey}, {
    configurable: false,
    enumerable: false,
    value: Object.freeze(${serializedConfig}),
    writable: false,
  });
})();`;
}

export function parseNativeBridgeConfig(
  value: unknown,
): ElectrobunNativeBridgeConfig | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const token = Reflect.get(value, "token");
  const nativeStorage = Reflect.get(value, "nativeStorage");
  const rawNativeKeystore = Reflect.get(value, "nativeKeystore");
  if (
    typeof token !== "string" ||
    !BRIDGE_TOKEN_PATTERN.test(token) ||
    typeof nativeStorage !== "boolean" ||
    typeof rawNativeKeystore !== "boolean"
  ) {
    return null;
  }
  return {
    nativeKeystore: rawNativeKeystore,
    nativeStorage,
    token,
  };
}
