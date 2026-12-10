import {
  createEngineClient,
  createWorkerEngineTransport,
} from "@tearleads/client-sdk";
import {
  createBrowserRustEngineCoordinator,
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
import { createElectrobunNativeSQLiteRuntime } from "./electrobunNativeSqliteRuntime";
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

function createFallbackWorkerEngineClient(options: CreateEngineClientOptions) {
  const workerUrl =
    location.protocol === "http:"
      ? "/engine-worker.js"
      : new URL("./engine-worker.js", import.meta.url);
  const coordinator = createBrowserRustEngineCoordinator({
    openOptions: {
      cipher: "chacha20",
      dbName: options.dbName,
      key: options.key,
      persistence: options.persistence,
      ...(options.runtimePeerSeed !== undefined
        ? { runtimePeerSeed: options.runtimePeerSeed }
        : {}),
      scopeKey: options.scopeKey,
    },
    workerUrl,
  });
  return Promise.resolve(
    createEngineClient(
      createWorkerEngineTransport(coordinator, {
        closeCoordinatorOnClose: true,
      }),
    ),
  );
}

const requireNativeStorage =
  typeof TEARLEADS_ELECTROBUN_NATIVE_STORAGE_REQUIRED === "boolean"
    ? TEARLEADS_ELECTROBUN_NATIVE_STORAGE_REQUIRED
    : false;
const nativeStorageConfig = resolveElectrobunNativeStorageConfig(
  readElectrobunNativeBridgeConfig(),
  requireNativeStorage,
);
const nativeBridgeClient = nativeStorageConfig
  ? createElectrobunNativeBridgeClient(nativeStorageConfig.token)
  : null;
const useNativeStorage = nativeBridgeClient !== null;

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
    // WKWebView cannot structured-clone a non-extractable CryptoKey into
    // IndexedDB (the default browser keyring) without keychain access, which an
    // unsigned dev app lacks; persist raw bytes so keyring init (SQLite cipher
    // key, identity persistence, crypto session) works on boot.
    //
    // Declared as a mode rather than by overriding createLocalKeyring, which
    // would make the keyring host-managed and disable PIN locking. The record
    // written is byte-identical, so existing installs are unaffected.
    localKeyringKeyMaterialStorage: "raw-bytes",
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
    // Electrobun has OPFS in its worker, but WKWebView does not expose
    // navigator.storage.getDirectory on the renderer main thread. The default
    // auto-detect path would fall back to ephemeral memory storage.
    storagePersistence: PERSISTENT_STORAGE_POLICY,
    telemetryConsent,
    wsUrl,
  }),
});
