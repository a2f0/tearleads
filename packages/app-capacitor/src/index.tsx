import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import { renderApp } from "app/client";
import {
  createAppBuildInfo,
  createAppHostConfig,
  resolveAppHostRuntimeConfig,
} from "app/host/AppHostConfig";
import { createTelemetryConsent } from "app/host/telemetryConsent";
import { createRoot } from "react-dom/client";
import { createCapacitorPurchases } from "./billing/capacitorPurchases";
import { openCapacitorSubscriptionManagement } from "./billing/capacitorSubscriptionManagement";
import { createCapacitorSQLiteRuntime } from "./database/capacitorSQLiteRuntime";
import { subscribeCapacitorConnectionRefresh } from "./device/capacitorConnectionRefresh";
import { subscribeCapacitorKeyboardVisibility } from "./device/capacitorKeyboardVisibility";
import { createCapacitorNetworkStatus } from "./device/capacitorNetworkStatus";
import { createNativePasswordKeychain } from "./device/capacitorPasswordKeychain";
import { createCapacitorScanner } from "./device/capacitorScanner";
import { syncStatusBarWithTheme } from "./device/statusBar";
import { configureNativeSentry } from "./diagnostics/sentry";
import { deleteStagedNativeFiles } from "./files/capacitorCacheFile";
import { createCapacitorFileSaver } from "./files/capacitorFileSaver";
import { createCapacitorFileViewer } from "./files/capacitorFileViewer";
import { clearNativeAppCache } from "./files/clearNativeAppCache";
import { createCapacitorNativeBlobStore } from "./native/capacitorNativeBlobStore";
import { createCapacitorNativeEngineClient } from "./native/capacitorNativeEngineClient";
import {
  createCapacitorNativeKeystore,
  resolveCapacitorKeystoreProvider,
} from "./native/capacitorNativeKeystore";
import { createCapacitorNativeSQLiteRuntime } from "./native/capacitorNativeSqliteRuntime";
import { renderStorageBootError } from "./native/capacitorStorageBoot";
import { resolveCapacitorBootStorage } from "./native/storageBootRecoveryState";
import {
  clearPinnedCapacitorStorageBackend,
  TearleadsEngine,
} from "./native/tearleadsEnginePlugin";

// The native build number (Android versionCode / iOS CFBundleVersion) is stamped
// into the native project by fastlane at release, not inlined into this bundle,
// so it is read at runtime from @capacitor/app rather than injected as build
// info. Only wired up under isNativePlatform(): App.getInfo() is unimplemented in
// the browser dev shell, where the Environment tab falls back to "unknown".
async function readNativeBuildNumber(): Promise<string> {
  const { build } = await App.getInfo();
  return build;
}

const elem = document.getElementById("root");
if (!elem) throw new Error("Root element not found");

// Shared across web/electrobun/capacitor via resolveAppHostRuntimeConfig; the
// VITE_ read stays here because only Vite inlines it. A release aimed at a laptop
// (10.0.1.10:8085) is caught at build time by the store-release scripts
// (scripts/release/*Release.sh) and the fastlane server.url guard, not here.
const { apiBaseUrl, wsUrl } = resolveAppHostRuntimeConfig({
  apiBaseUrl: import.meta.env.VITE_API_BASE_URL,
  wsUrl: import.meta.env.VITE_WS_URL,
});

// Error reports follow the user's anonymous-telemetry opt-in, which starts off.
const telemetryConsent = createTelemetryConsent();
const diagnostics = await configureNativeSentry(telemetryConsent);
const clearCapacitorNativeCache = () =>
  clearNativeAppCache({
    deleteStagedFiles: deleteStagedNativeFiles,
    // `createCapacitorPurchases()` returns the process-wide cached
    // singleton shared with `createPurchases` below.
    resetPurchases: () => createCapacitorPurchases().reset(),
    wipeNativeStorage: async () => {
      await TearleadsEngine.storageWipe();
      clearPinnedCapacitorStorageBackend(window.localStorage);
    },
  });

const storageBoot = await resolveCapacitorBootStorage({
  diagnostics,
  isNativePlatform: Capacitor.isNativePlatform(),
  pinStore: window.localStorage,
});
if (!storageBoot.ok) {
  syncStatusBarWithTheme();
  renderStorageBootError({
    clearLocalStorage: () => window.localStorage.clear(),
    clearNativeCache: clearCapacitorNativeCache,
    clearSessionStorage: () => window.sessionStorage.clear(),
    error: storageBoot.error,
    pinStore: window.localStorage,
    reload: () => window.location.reload(),
    rootElem: elem,
  });
} else {
  const { useNativeEngine, useNativeStorage } = storageBoot;
  const hostConfig = createAppHostConfig({
    apiBaseUrl,
    diagnostics,
    telemetryConsent,
    // Resolved and inlined by vite.config.ts.
    buildInfo: createAppBuildInfo({
      commit: import.meta.env.VITE_GIT_SHA,
      packageVersionsJson: import.meta.env.VITE_PACKAGE_VERSIONS,
      target: "capacitor",
      version: import.meta.env.VITE_APP_VERSION,
    }),
    // A device reset also removes files staged natively, outside WebView
    // storage: decrypted share and preview copies and camera captures. The
    // browser dev shell's Filesystem lives in IndexedDB, which the reset clears.
    clearNativeCache: Capacitor.isNativePlatform()
      ? clearCapacitorNativeCache
      : undefined,
    // Native disk blobs and native Rust `SQLite3MultipleCiphers` activate
    // atomically together once the mobile binary links `libtearleads_native`
    // (avoiding a half-moved state where blobs move to disk while SQLite remains
    // in WebView OPFS). `TearleadsProvider` wraps every native disk blob in
    // local-keyring AES-256-GCM while keeping PIN locking intact.
    createBackingBlobStore: useNativeStorage
      ? (namespace) =>
          createCapacitorNativeBlobStore(TearleadsEngine, namespace)
      : undefined,
    createEngineClient: useNativeEngine
      ? (options) => createCapacitorNativeEngineClient(TearleadsEngine, options)
      : undefined,
    // On native mobile storage (iOS Keychain / Android Keystore via
    // TearleadsEngine), inject a host-backed WrappingKeyKeystore so raw
    // wrapping-key bytes never enter WebView IndexedDB while keeping PIN
    // locking enabled via LocalKeyringLockProvider. Browser dev shells leave
    // this unset to use standard non-extractable CryptoKey IndexedDB; legacy
    // `"webview"` pinned installs no longer persist extractable raw bytes.
    createWrappingKeyKeystore: useNativeStorage
      ? () =>
          createCapacitorNativeKeystore(
            TearleadsEngine,
            resolveCapacitorKeystoreProvider(Capacitor.getPlatform()),
          )
      : undefined,
    // Neither native WebView implements window.print(), so a print action would
    // silently do nothing; the share sheet a download opens offers Print.
    disablePrinting: Capacitor.isNativePlatform(),
    // The WebView has no browser download destination, so the default anchor
    // saver is a no-op; write the bytes and open the native share sheet instead.
    createFileSaver: createCapacitorFileSaver,
    createFileViewer: Capacitor.isNativePlatform()
      ? createCapacitorFileViewer
      : undefined,
    // Native connectivity via @capacitor/network — the Android WebView's
    // navigator.onLine reports offline while genuinely connected.
    createNetworkStatus: createCapacitorNetworkStatus,
    // Google Password Manager through Credential Manager on Android, and iCloud
    // Keychain on iOS for the domain the build's entitlement associates.
    createPasswordKeychain: Capacitor.isNativePlatform()
      ? createNativePasswordKeychain
      : undefined,
    createPurchases: createCapacitorPurchases,
    createScanner: Capacitor.isNativePlatform()
      ? createCapacitorScanner
      : undefined,
    // Use the native Rust `SQLite3MultipleCiphers` plugin when linked into the
    // mobile binary; otherwise run the dedicated WebView SQLite worker.
    createSQLiteRuntime: useNativeStorage
      ? () => createCapacitorNativeSQLiteRuntime(TearleadsEngine)
      : createCapacitorSQLiteRuntime,
    navigationMode: Capacitor.isNativePlatform() ? "routed" : undefined,
    openSubscriptionManagement:
      Capacitor.getPlatform() === "ios"
        ? openCapacitorSubscriptionManagement
        : undefined,
    probeApiNetworkFailures: true,
    readNativeBuildNumber: Capacitor.isNativePlatform()
      ? readNativeBuildNumber
      : undefined,
    // Reuse one dedicated SQLite worker across identity switches instead of
    // tearing it down and constructing a new one (which fails on a WebView and
    // wedged provisioning of a second local identity).
    reuseDatabaseWorker: true,
    // Force OPFS persistence: iOS WKWebView does not expose
    // navigator.storage.getDirectory on the main thread, so the auto-detect path
    // would fall back to ephemeral memory storage. Android's Chromium WebView
    // already resolves to this, so it is a no-op there.
    storagePersistence: PERSISTENT_STORAGE_POLICY,
    subscribeConnectionRefresh: Capacitor.isNativePlatform()
      ? subscribeCapacitorConnectionRefresh
      : undefined,
    subscribeKeyboardVisibility: Capacitor.isNativePlatform()
      ? subscribeCapacitorKeyboardVisibility
      : undefined,
    wsUrl,
  });

  syncStatusBarWithTheme();

  renderApp(createRoot(elem), { hostConfig });
}
