import {
  type WipeOpfsStorageResult,
  wipeOpfsStorage,
} from "@tearleads/client-sdk/sqlite";
import type { AppDiagnostics } from "@tearleads/diagnostics/activity";
import {
  CAPACITOR_STORAGE_BACKEND_KEY,
  clearPinnedCapacitorStorageBackend,
  detectExistingWebViewVaultData,
  resolveCapacitorNativeEngineCapabilities,
  type StoragePinStore,
  selectAndPinCapacitorStorageBackend,
  type TearleadsEngineCapabilities,
} from "./tearleadsEnginePlugin";

const WORKER_STORAGE_WIPE_KEY = "tearleads.device-reset.worker-storage-wipe";
const KNOWN_KEYRING_INDEXED_DB_NAMES = [
  "tearleads-local-keyring",
  "tearleads-local-keyring-manifests",
] as const;

export type StorageBootRecoveryState =
  | { readonly status: "error" }
  | { readonly status: "confirming-reset" }
  | { readonly status: "resetting" };

export type StorageBootRecoveryEvent =
  | { readonly type: "request-reset" }
  | { readonly type: "cancel-reset" }
  | { readonly type: "confirm-reset" };

export function transitionStorageBootRecoveryState(
  state: StorageBootRecoveryState,
  event: StorageBootRecoveryEvent,
): StorageBootRecoveryState {
  if (state.status === "resetting") {
    return state;
  }
  switch (event.type) {
    case "request-reset":
      return state.status === "error" ? { status: "confirming-reset" } : state;
    case "cancel-reset":
      return state.status === "confirming-reset" ? { status: "error" } : state;
    case "confirm-reset":
      return state.status === "confirming-reset"
        ? { status: "resetting" }
        : state;
  }
}

export type CapacitorBootStorageResult =
  | {
      readonly ok: true;
      readonly useNativeEngine: boolean;
      readonly useNativeKeystore: boolean;
      readonly useNativeStorage: boolean;
    }
  | { readonly error: unknown; readonly ok: false };

export async function resolveCapacitorBootStorage(deps: {
  readonly detectExistingWebViewData?: () => Promise<boolean>;
  readonly diagnostics?: AppDiagnostics | undefined;
  readonly isNativePlatform: boolean;
  readonly pinStore: StoragePinStore;
  readonly readCapabilities?: () => Promise<TearleadsEngineCapabilities>;
}): Promise<CapacitorBootStorageResult> {
  if (!deps.isNativePlatform) {
    return {
      ok: true,
      useNativeEngine: false,
      useNativeKeystore: false,
      useNativeStorage: false,
    };
  }
  try {
    const pinned = deps.pinStore.getItem(CAPACITOR_STORAGE_BACKEND_KEY);
    // Existing WebView installs skip the native plugin and IndexedDB probes
    // completely so a native bridge error can never block them at boot.
    if (pinned === "webview") {
      return {
        ok: true,
        useNativeEngine: false,
        useNativeKeystore: false,
        useNativeStorage: false,
      };
    }
    if (pinned !== null && pinned !== "native") {
      throw new Error(
        `Unknown persisted Capacitor storage backend marker: ${pinned}`,
      );
    }
    const capabilities = await (
      deps.readCapabilities ?? resolveCapacitorNativeEngineCapabilities
    )();
    // Only scan WebView storage when no backend is pinned and no native files
    // already exist on disk.
    const hasExistingWebViewData =
      pinned === null && !capabilities.hasNativeData
        ? await (
            deps.detectExistingWebViewData ?? detectExistingWebViewVaultData
          )()
        : false;
    const backend = selectAndPinCapacitorStorageBackend(
      capabilities,
      deps.pinStore,
      hasExistingWebViewData,
    );
    const useNativeStorage = backend === "native";
    return {
      ok: true,
      useNativeEngine: useNativeStorage && capabilities.nativeEngine === true,
      useNativeKeystore:
        useNativeStorage && capabilities.nativeKeystore === true,
      useNativeStorage,
    };
  } catch (error) {
    deps.diagnostics?.captureError(error, {
      area: "root",
      source: "boundary",
    });
    return { error, ok: false };
  }
}

function deleteIndexedDbByName(
  factory: Pick<IDBFactory, "deleteDatabase">,
  name: string,
): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = factory.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function wipeAllIndexedDbDatabases(
  factory:
    | Pick<IDBFactory, "databases" | "deleteDatabase">
    | undefined = typeof indexedDB !== "undefined" ? indexedDB : undefined,
): Promise<void> {
  if (!factory) {
    return;
  }
  const names = new Set<string>(KNOWN_KEYRING_INDEXED_DB_NAMES);
  if (typeof factory.databases === "function") {
    try {
      for (const db of await factory.databases()) {
        if (typeof db.name === "string" && db.name.length > 0) {
          names.add(db.name);
        }
      }
    } catch {
      // Fall back to deleting known keyring databases.
    }
  }
  for (const name of names) {
    await deleteIndexedDbByName(factory, name);
  }
}

export async function executeStorageBootReset(deps: {
  readonly clearLocalStorage: () => void;
  readonly clearNativeCache: () => Promise<void>;
  readonly clearSessionStorage?: (() => void) | undefined;
  readonly deleteIndexedDb?: (() => Promise<void>) | undefined;
  readonly pinStore: StoragePinStore;
  readonly reload: () => void;
  readonly wipeOpfs?: (() => Promise<WipeOpfsStorageResult>) | undefined;
}): Promise<void> {
  let opfsResult: WipeOpfsStorageResult = "unavailable";
  try {
    opfsResult = await (deps.wipeOpfs ?? wipeOpfsStorage)();
  } catch {
    opfsResult = "unavailable";
  }
  try {
    await (deps.deleteIndexedDb ?? (() => wipeAllIndexedDbDatabases()))();
  } catch {
    // Proceed so native storage and localStorage still clear.
  }
  try {
    await deps.clearNativeCache();
  } catch {
    // Proceed so WebView storage clears and the user can recover.
  }
  try {
    deps.clearSessionStorage?.();
  } catch {
    // Ignore sessionStorage errors during emergency recovery.
  }
  try {
    clearPinnedCapacitorStorageBackend(deps.pinStore);
    deps.clearLocalStorage();
    if (opfsResult === "unavailable") {
      deps.pinStore.setItem(WORKER_STORAGE_WIPE_KEY, "1");
    }
  } catch {
    // Ignore WebView storage errors during emergency recovery.
  }
  deps.reload();
}
