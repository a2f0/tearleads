import {
  createSQLiteRuntime,
  PERSISTENT_STORAGE_POLICY,
} from "@tearleads/client-sdk/sqlite";
import { renderApp } from "app/client";
import {
  APP_HOST_PROFILES,
  type CreateEngineClientOptions,
  createAppBuildInfo,
  createAppHostConfig,
  resolveAppHostRuntimeConfig,
} from "app/host/AppHostConfig";
import { createTelemetryConsent } from "app/host/telemetryConsent";
import { createRoot } from "react-dom/client";
import { configureElectrobunSentry } from "../diagnostics/sentry";
import { createElectrobunFileSaver } from "./electrobunFileSaver";
import { createElectrobunNativeBlobStore } from "./electrobunNativeBlobStore";
import { createElectrobunNativeEngineClient } from "./electrobunNativeEngineClient";
import { createElectrobunNativeKeystore } from "./electrobunNativeKeystore";
import { createElectrobunNativeSQLiteRuntime } from "./electrobunNativeSqliteRuntime";
import { createFallbackWorkerEngineClient } from "./electrobunWorkerEngineClient";
import { shareTelemetryConsentWithMainProcess } from "./mainProcessTelemetryConsent";
import {
  createElectrobunNativeBridgeClient,
  readElectrobunNativeBridgeConfig,
  resolveElectrobunNativeStorageConfig,
} from "./nativeBridgeClient";

function createFallbackWorkerSQLiteRuntime() {
  const workerUrl =
    location.protocol === "http:"
      ? "/worker.js"
      : new URL("./worker.js", import.meta.url);

  return createSQLiteRuntime({
    // Electrobun is a single desktop webview; use the dedicated worker path and
    // avoid SharedWorker coordination that is meant for multi-tab browsers.
    sharedWorkerConstructor: null,
    workerUrl,
  });
}

const requireNativeStorage =
  typeof TEARLEADS_ELECTROBUN_NATIVE_STORAGE_REQUIRED === "boolean"
    ? TEARLEADS_ELECTROBUN_NATIVE_STORAGE_REQUIRED
    : true;
const nativeStorageConfig = resolveElectrobunNativeStorageConfig(
  readElectrobunNativeBridgeConfig(),
  requireNativeStorage,
);
const nativeBridgeClient = nativeStorageConfig
  ? createElectrobunNativeBridgeClient(nativeStorageConfig.token)
  : null;
const useNativeStorage = nativeBridgeClient !== null;
const useNativeKeystore =
  useNativeStorage && nativeStorageConfig?.nativeKeystore === true;

const elem = document.getElementById("root");
if (!elem) {
  throw new Error("Root element not found");
}

// Shared with web/capacitor via resolveAppHostRuntimeConfig. Defaults to
// localhost:3001 when unset (the desktop dev shell's usual target); reads
// BUN_PUBLIC_API_BASE_URL so a packaged build can point elsewhere, which the
// old hardcoded URL could not.
const { apiBaseUrl, wsUrl } = resolveAppHostRuntimeConfig({
  apiBaseUrl: process.env.BUN_PUBLIC_API_BASE_URL,
  wsUrl: process.env.BUN_PUBLIC_WS_URL,
});

// Both processes' reports follow the user's opt-in, which starts off.
const telemetryConsent = createTelemetryConsent();
shareTelemetryConsentWithMainProcess(telemetryConsent);

renderApp(createRoot(elem), {
  hostConfig: createAppHostConfig({
    apiBaseUrl,
    // Inert until a packaged release build inlines a desktop DSN: with none
    // resolved this is undefined and the app keeps its local-only System
    // Monitor logging, exactly as before.
    diagnostics: configureElectrobunSentry(telemetryConsent),
    // Stamped by scripts/lib/withBuildInfoEnv.sh and inlined by the renderer defines
    // in electrobun.config.ts.
    buildInfo: createAppBuildInfo({
      commit: process.env.BUN_PUBLIC_GIT_SHA,
      packageVersionsJson: process.env.BUN_PUBLIC_PACKAGE_VERSIONS,
      target: "electrobun",
      version: process.env.BUN_PUBLIC_APP_VERSION,
    }),
    // Electrobun's macOS WKWebView implements no print handler, so
    // window.print() silently does nothing there. Printing through the CEF
    // renderer (Windows and Linux) is unverified, so it stays off everywhere.
    disablePrinting: true,
    // The desktop WKWebView has no browser download destination; route the
    // download through the Bun main process, which writes to ~/Downloads.
    createFileSaver: createElectrobunFileSaver,
    ...(useNativeStorage && nativeBridgeClient
      ? {
          clearNativeCache: () => nativeBridgeClient.wipeStorage(),
          createBackingBlobStore: (namespace: string) =>
            createElectrobunNativeBlobStore(nativeBridgeClient, namespace),
          createEngineClient: (options: CreateEngineClientOptions) =>
            createElectrobunNativeEngineClient(nativeBridgeClient, options),
          createSQLiteRuntime: () =>
            createElectrobunNativeSQLiteRuntime(nativeBridgeClient),
          // Wrapping keys live in the OS Keychain / Credential Manager / Linux
          // Secret Service inside the Bun main process (never crossing into the
          // WebView), while LocalKeyringLockProvider keeps PIN locking enabled.
          // Headless Linux without a Secret Service daemon falls back cleanly
          // to Chromium CEF's non-extractable CryptoKey IndexedDB store.
          ...(useNativeKeystore
            ? {
                createWrappingKeyKeystore: () =>
                  createElectrobunNativeKeystore(nativeBridgeClient),
              }
            : {}),
        }
      : {
          createEngineClient: createFallbackWorkerEngineClient,
          createSQLiteRuntime: createFallbackWorkerSQLiteRuntime,
        }),
    probeApiNetworkFailures: true,
    profile: APP_HOST_PROFILES.app,
    // Electrobun is also a single WKWebView backed by one dedicated worker.
    // Reinitialize that worker across identity switches instead of constructing
    // a replacement, which has the same WebKit worker-startup failure mode as
    // Capacitor's iOS shell.
    reuseDatabaseWorker: true,
    // Desktop persistence is backed by the Bun main process's native Rust
    // SQLite3MultipleCiphers bridge under Utils.paths.userData; explicitly
    // select persistent storage rather than relying on browser OPFS feature
    // detection (which WKWebView omits on the main thread).
    storagePersistence: PERSISTENT_STORAGE_POLICY,
    telemetryConsent,
    wsUrl,
  }),
});
