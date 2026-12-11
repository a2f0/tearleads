import { registerPlugin } from "@capacitor/core";

export interface TearleadsEngineCapabilities {
  readonly hasNativeData: boolean;
  readonly nativeBlobs: boolean;
  readonly nativeEngine?: boolean | undefined;
  readonly nativeKeystore?: boolean | undefined;
  readonly nativeSqlite: boolean;
}

export interface TearleadsEngineBlobStatResponse {
  readonly byteLength: number;
  readonly exists: boolean;
}

export interface TearleadsEngineBlobReadResponse {
  readonly base64?: string;
  readonly exists: boolean;
  readonly totalByteLength: number;
}

export interface TearleadsEngineBlobWriteBeginResponse {
  readonly uploadId: string;
}

export interface TearleadsEngineSqliteRpcResponse {
  readonly responseJson: string;
}

export interface TearleadsEngineKeystoreEnsureResponse {
  readonly keyId: string;
  readonly provider: string;
}

export interface TearleadsEngineKeystoreWrapResponse {
  readonly algorithm: string;
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly keyId: string;
  readonly provider: string;
}

export interface TearleadsEngineKeystoreUnwrapResponse {
  readonly plaintextBase64: string;
}

export interface TearleadsEnginePlugin {
  blobDelete(options: {
    readonly namespace: string;
    readonly storageKey: string;
  }): Promise<void>;
  blobRead(options: {
    readonly byteLength?: number;
    readonly namespace: string;
    readonly offset?: number;
    readonly storageKey: string;
  }): Promise<TearleadsEngineBlobReadResponse>;
  blobStat(options: {
    readonly namespace: string;
    readonly storageKey: string;
  }): Promise<TearleadsEngineBlobStatResponse>;
  blobWrite(options: {
    readonly base64: string;
    readonly namespace: string;
    readonly storageKey: string;
  }): Promise<void>;
  blobWriteAbort(options: { readonly uploadId: string }): Promise<void>;
  blobWriteBegin(options: {
    readonly namespace: string;
    readonly storageKey: string;
  }): Promise<TearleadsEngineBlobWriteBeginResponse>;
  blobWriteChunk(options: {
    readonly base64: string;
    readonly uploadId: string;
  }): Promise<void>;
  blobWriteCommit(options: { readonly uploadId: string }): Promise<void>;
  engineRpc(options: {
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }): Promise<TearleadsEngineSqliteRpcResponse>;
  getCapabilities(): Promise<TearleadsEngineCapabilities>;
  keystoreDelete(options: { readonly scopeHash: string }): Promise<void>;
  keystoreEnsure(options: {
    readonly scopeHash: string;
  }): Promise<TearleadsEngineKeystoreEnsureResponse>;
  keystoreUnwrap(options: {
    readonly aadBase64: string;
    readonly ciphertextBase64: string;
    readonly ivBase64: string;
    readonly keyId: string;
  }): Promise<TearleadsEngineKeystoreUnwrapResponse>;
  keystoreWrap(options: {
    readonly aadBase64: string;
    readonly keyId: string;
    readonly plaintextBase64: string;
  }): Promise<TearleadsEngineKeystoreWrapResponse>;
  sqliteRpc(options: {
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }): Promise<TearleadsEngineSqliteRpcResponse>;
  storageWipe(): Promise<void>;
}

export const TearleadsEngine: TearleadsEnginePlugin =
  registerPlugin<TearleadsEnginePlugin>("TearleadsEngine");

export type CapacitorStorageBackend = "native" | "webview";

export interface StoragePinStore {
  getItem(key: string): string | null;
  removeItem(key: string): void;
  setItem(key: string, value: string): void;
}

export const CAPACITOR_STORAGE_BACKEND_KEY =
  "tearleads:capacitor:storage-backend";

export function resolveCapacitorStorageBackend(
  capabilities: TearleadsEngineCapabilities,
  pinnedBackend: string | null,
  hasExistingWebViewData = false,
): CapacitorStorageBackend {
  const nativeReady = capabilities.nativeBlobs && capabilities.nativeSqlite;
  if (pinnedBackend === "native") {
    if (!nativeReady) {
      throw new Error(
        "Native storage engine is unavailable for an existing native vault; refusing to fall back to WebView storage.",
      );
    }
    return "native";
  }
  if (pinnedBackend === "webview") {
    return "webview";
  }
  if (pinnedBackend !== null) {
    throw new Error(
      `Unknown persisted Capacitor storage backend marker: ${pinnedBackend}`,
    );
  }
  if (capabilities.hasNativeData) {
    if (!nativeReady) {
      throw new Error(
        "Existing native vault files were found on disk, but the native storage engine is unavailable; refusing to fall back to WebView storage.",
      );
    }
    return "native";
  }
  if (hasExistingWebViewData) {
    return "webview";
  }
  return nativeReady ? "native" : "webview";
}

export function selectAndPinCapacitorStorageBackend(
  capabilities: TearleadsEngineCapabilities,
  store: StoragePinStore,
  hasExistingWebViewData = false,
): CapacitorStorageBackend {
  const pinned = store.getItem(CAPACITOR_STORAGE_BACKEND_KEY);
  const selected = resolveCapacitorStorageBackend(
    capabilities,
    pinned,
    hasExistingWebViewData,
  );
  if (pinned === null) {
    store.setItem(CAPACITOR_STORAGE_BACKEND_KEY, selected);
  }
  return selected;
}

const KNOWN_WEBVIEW_VAULT_LOCAL_STORAGE_PREFIXES = [
  "tearleads.local-keyring.",
] as const;

const KNOWN_WEBVIEW_VAULT_INDEXED_DB_NAMES = new Set([
  "tearleads-local-keyring",
  "tearleads-local-keyring-manifests",
]);

function readWindowLocalStorageKeys(): readonly string[] {
  if (typeof window === "undefined") {
    return [];
  }
  const keys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key !== null) {
      keys.push(key);
    }
  }
  return keys;
}

export async function detectExistingWebViewVaultData(deps?: {
  readonly listIndexedDbNames?: () => Promise<readonly string[]>;
  readonly listLocalStorageKeys?: () => readonly string[];
}): Promise<boolean> {
  const localKeys =
    deps?.listLocalStorageKeys?.() ?? readWindowLocalStorageKeys();
  if (
    localKeys.some((key) =>
      KNOWN_WEBVIEW_VAULT_LOCAL_STORAGE_PREFIXES.some((prefix) =>
        key.startsWith(prefix),
      ),
    )
  ) {
    return true;
  }
  if (deps?.listIndexedDbNames) {
    const names = await deps.listIndexedDbNames();
    return names.some((name) => KNOWN_WEBVIEW_VAULT_INDEXED_DB_NAMES.has(name));
  }
  if (
    typeof indexedDB !== "undefined" &&
    typeof indexedDB.databases === "function"
  ) {
    try {
      const dbs = await indexedDB.databases();
      return dbs.some(
        (db) =>
          typeof db.name === "string" &&
          KNOWN_WEBVIEW_VAULT_INDEXED_DB_NAMES.has(db.name),
      );
    } catch {
      return false;
    }
  }
  return false;
}

export function clearPinnedCapacitorStorageBackend(
  store: StoragePinStore,
): void {
  store.removeItem(CAPACITOR_STORAGE_BACKEND_KEY);
}

export async function resolveCapacitorNativeEngineCapabilities(
  plugin: TearleadsEnginePlugin = TearleadsEngine,
): Promise<TearleadsEngineCapabilities> {
  const raw: unknown = await plugin.getCapabilities();
  if (typeof raw !== "object" || raw === null) {
    throw new Error("TearleadsEngine.getCapabilities returned invalid data.");
  }
  const hasNativeData = Reflect.get(raw, "hasNativeData");
  const nativeBlobs = Reflect.get(raw, "nativeBlobs");
  const rawNativeEngine = Reflect.get(raw, "nativeEngine");
  const rawNativeKeystore = Reflect.get(raw, "nativeKeystore");
  const nativeSqlite = Reflect.get(raw, "nativeSqlite");
  if (
    typeof hasNativeData !== "boolean" ||
    typeof nativeBlobs !== "boolean" ||
    typeof nativeSqlite !== "boolean" ||
    (rawNativeEngine !== undefined && typeof rawNativeEngine !== "boolean") ||
    (rawNativeKeystore !== undefined && typeof rawNativeKeystore !== "boolean")
  ) {
    throw new Error(
      "TearleadsEngine.getCapabilities returned malformed flags.",
    );
  }
  return {
    hasNativeData,
    nativeBlobs,
    nativeEngine: rawNativeEngine ?? false,
    nativeKeystore: rawNativeKeystore ?? false,
    nativeSqlite,
  };
}
