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
export const ELECTROBUN_NATIVE_STORAGE_WIPE_PATH =
  "/__electrobun/native/storage/wipe";
export const ELECTROBUN_NATIVE_MANIFEST_PATHS = {
  createIfAbsent: "/__electrobun/native/manifest/create-if-absent",
  delete: "/__electrobun/native/manifest/delete",
  load: "/__electrobun/native/manifest/load",
  save: "/__electrobun/native/manifest/save",
} as const;

const BRIDGE_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;
const ALLOWED_ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:\d+$/u;
/** Binary `tearleads.core.v1.RpcRequest` -> `RpcResponse` engine RPC route. */
export const ELECTROBUN_NATIVE_ENGINE_PROTO_PATH =
  "/__electrobun/native/engine/proto";
/** Long-poll JSON route draining push events emitted by Rust `NativeSyncDriver`. */
export const ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH =
  "/__electrobun/native/engine/events";
/** Request header carrying the opened native engine connection ID on binary routes. */
export const ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER =
  "x-electrobun-engine-connection-id";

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
