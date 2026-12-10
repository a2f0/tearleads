import { registerPlugin } from "@capacitor/core";

export interface TearleadsEngineCapabilities {
  readonly nativeBlobs: boolean;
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
  getCapabilities(): Promise<TearleadsEngineCapabilities>;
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

export async function detectExistingWebViewVaultData(deps?: {
  readonly listIndexedDbNames?: () => Promise<readonly string[]>;
  readonly localStorageKeyCount?: () => number;
}): Promise<boolean> {
  const keyCount =
    deps?.localStorageKeyCount?.() ??
    (typeof window !== "undefined" ? window.localStorage.length : 0);
  if (keyCount > 0) {
    return true;
  }
  if (deps?.listIndexedDbNames) {
    return (await deps.listIndexedDbNames()).length > 0;
  }
  if (
    typeof indexedDB !== "undefined" &&
    typeof indexedDB.databases === "function"
  ) {
    try {
      const dbs = await indexedDB.databases();
      return dbs.length > 0;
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
  const nativeBlobs = Reflect.get(raw, "nativeBlobs");
  const nativeSqlite = Reflect.get(raw, "nativeSqlite");
  if (typeof nativeBlobs !== "boolean" || typeof nativeSqlite !== "boolean") {
    throw new Error(
      "TearleadsEngine.getCapabilities returned malformed flags.",
    );
  }
  return { nativeBlobs, nativeSqlite };
}
