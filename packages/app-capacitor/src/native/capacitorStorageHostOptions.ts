import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import type { AppHostConfigOptions } from "app/host/AppHostConfig";
import { createCapacitorSQLiteRuntime } from "../database/capacitorSQLiteRuntime";
import { createCapacitorNativeBlobStore } from "./capacitorNativeBlobStore";
import {
  createCapacitorNativeEngineClient,
  createCapacitorWebEngineClient,
  deleteCapacitorNativeEngineDatabase,
  deleteCapacitorWebEngineDatabase,
} from "./capacitorNativeEngineClient";
import { resolveCapacitorKeyringHostOptions } from "./capacitorNativeKeystore";
import { createCapacitorNativeSQLiteRuntime } from "./capacitorNativeSqliteRuntime";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

export interface CapacitorStorageHostOptionsInput {
  readonly isNativePlatform: boolean;
  readonly platform: string;
  readonly plugin: TearleadsEnginePlugin;
  readonly useNativeEngine: boolean;
  readonly useNativeKeystore: boolean;
  readonly useNativeStorage: boolean;
}

/**
 * Resolves the storage, SQLite, engine, keyring, and worker-lifecycle options
 * for Capacitor boot:
 * - Native installs (`useNativeStorage: true`): run in-process on
 *   `libtearleads_native` via `TearleadsEngine` with `reuseDatabaseWorker:
 *   false` and `releaseDatabaseOnPageHide: false`.
 * - Legacy `"webview"`-pinned mobile installs (and the browser dev shell): keep
 *   the dedicated WebView SQLite worker with `reuseDatabaseWorker: true` and
 *   `releaseDatabaseOnPageHide: true`.
 */
export function resolveCapacitorStorageHostOptions(
  input: CapacitorStorageHostOptionsInput,
): Pick<
  AppHostConfigOptions,
  | "createBackingBlobStore"
  | "createEngineClient"
  | "createSQLiteRuntime"
  | "createWrappingKeyKeystore"
  | "deleteEngineDatabase"
  | "localKeyringKeyMaterialStorage"
  | "releaseDatabaseOnPageHide"
  | "reuseDatabaseWorker"
  | "storagePersistence"
> {
  const {
    isNativePlatform,
    platform,
    plugin,
    useNativeEngine,
    useNativeKeystore,
    useNativeStorage,
  } = input;

  return {
    // Native disk blobs and native Rust `SQLite3MultipleCiphers` activate
    // atomically together once the mobile binary links `libtearleads_native`
    // (avoiding a half-moved state where blobs move to disk while SQLite remains
    // in WebView OPFS). `TearleadsProvider` wraps every native disk blob in
    // local-keyring AES-256-GCM while keeping PIN locking intact.
    createBackingBlobStore: useNativeStorage
      ? (namespace) => createCapacitorNativeBlobStore(plugin, namespace)
      : undefined,
    createEngineClient: useNativeEngine
      ? (options) => createCapacitorNativeEngineClient(plugin, options)
      : createCapacitorWebEngineClient,
    deleteEngineDatabase: useNativeEngine
      ? (options) => deleteCapacitorNativeEngineDatabase(plugin, options)
      : deleteCapacitorWebEngineDatabase,
    // Native mobile storage with TearleadsEngine keystore support uses iOS
    // Keychain / Android Keystore (keeping PIN locking enabled and migrating
    // pre-existing raw-bytes manifests). Legacy `"webview"`-pinned installs
    // retain raw-bytes compatibility until reset; browser dev shells use
    // standard non-extractable CryptoKey IndexedDB.
    ...resolveCapacitorKeyringHostOptions({
      isNativePlatform,
      platform,
      plugin,
      useNativeKeystore,
    }),
    // Use the native Rust `SQLite3MultipleCiphers` plugin when linked into the
    // mobile binary; otherwise run the dedicated WebView SQLite worker.
    createSQLiteRuntime: useNativeStorage
      ? () => createCapacitorNativeSQLiteRuntime(plugin)
      : createCapacitorSQLiteRuntime,
    // Native installs run in-process on `libtearleads_native` and hold no OPFS
    // WebWorker handles; keep OPFS pagehide release and single-worker reuse
    // enabled strictly for legacy `"webview"`-pinned installs (and the browser
    // dev shell), where spawning a second WebView worker wedges second-identity
    // provisioning.
    releaseDatabaseOnPageHide: !useNativeStorage,
    reuseDatabaseWorker: !useNativeStorage,
    // Force persistent storage: iOS WKWebView omits
    // navigator.storage.getDirectory on the main thread, so auto-detection
    // would otherwise fall back to ephemeral memory storage.
    storagePersistence: PERSISTENT_STORAGE_POLICY,
  };
}
