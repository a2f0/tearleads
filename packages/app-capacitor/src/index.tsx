import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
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
import { BackgroundSync } from "./device/backgroundSyncPlugin";
import { createNativeBackgroundAudioPlayer } from "./device/capacitorBackgroundAudio";
import {
  type CapacitorBackgroundSyncController,
  createCapacitorBackgroundSyncController,
} from "./device/capacitorBackgroundSync";
import { createCapacitorHostConnectionSubscriber } from "./device/capacitorHostConnection";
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
import { renderStorageBootError } from "./native/capacitorStorageBoot";
import { resolveCapacitorStorageHostOptions } from "./native/capacitorStorageHostOptions";
import { resolveCapacitorBootStorage } from "./native/storageBootRecoveryState";
import { TearleadsEngine } from "./native/tearleadsEnginePlugin";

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
const { apiBaseUrl, transparencyTrustManifestJson, wsUrl } =
  resolveAppHostRuntimeConfig({
    apiBaseUrl: import.meta.env.VITE_API_BASE_URL,
    transparencyTrustManifestJson: import.meta.env
      .VITE_TRANSPARENCY_TRUST_MANIFEST_JSON,
    wsUrl: import.meta.env.VITE_WS_URL,
  });

// Error reports follow the user's anonymous-telemetry opt-in, which starts off.
const telemetryConsent = createTelemetryConsent();
const diagnostics = await configureNativeSentry(telemetryConsent);
const backgroundAudioPlayer = Capacitor.isNativePlatform()
  ? createNativeBackgroundAudioPlayer()
  : undefined;
let backgroundSyncController: CapacitorBackgroundSyncController | undefined;
const clearCapacitorNativeCache = () =>
  clearNativeAppCache({
    clearBackgroundSync: Capacitor.isNativePlatform()
      ? () =>
          backgroundSyncController
            ? backgroundSyncController.clearProfile()
            : BackgroundSync.clearProfile()
      : undefined,
    deleteStagedFiles: deleteStagedNativeFiles,
    // `createCapacitorPurchases()` returns the process-wide cached
    // singleton shared with `createPurchases` below.
    resetPurchases: () => createCapacitorPurchases().reset(),
    stopBackgroundAudio: backgroundAudioPlayer
      ? () => backgroundAudioPlayer.stop()
      : undefined,
    wipeNativeStorage: async () => {
      await TearleadsEngine.storageWipe();
    },
  });

const storageBoot = await resolveCapacitorBootStorage({
  diagnostics,
  isNativePlatform: Capacitor.isNativePlatform(),
});
if (!storageBoot.ok) {
  syncStatusBarWithTheme();
  renderStorageBootError({
    clearLocalStorage: () => window.localStorage.clear(),
    clearNativeCache: clearCapacitorNativeCache,
    clearSessionStorage: () => window.sessionStorage.clear(),
    error: storageBoot.error,
    reload: () => window.location.reload(),
    rootElem: elem,
  });
} else {
  const { useNativeEngine, useNativeKeystore } = storageBoot;
  backgroundSyncController =
    Capacitor.isNativePlatform() && useNativeEngine
      ? createCapacitorBackgroundSyncController()
      : undefined;
  const subscribeHostConnection = Capacitor.isNativePlatform()
    ? createCapacitorHostConnectionSubscriber({
        shouldDeferSuspend: () =>
          backgroundSyncController?.hasActiveProfile() ?? false,
      })
    : undefined;
  const hostConfig = createAppHostConfig({
    apiBaseUrl,
    backgroundAudioPlayer,
    backgroundSyncController,
    diagnostics,
    telemetryConsent,
    ...(transparencyTrustManifestJson !== undefined
      ? { transparencyTrustManifestJson }
      : {}),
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
    ...resolveCapacitorStorageHostOptions({
      isNativePlatform: Capacitor.isNativePlatform(),
      platform: Capacitor.getPlatform(),
      plugin: TearleadsEngine,
      ...(transparencyTrustManifestJson !== undefined
        ? { transparencyTrustManifestJson }
        : {}),
      useNativeEngine,
      useNativeKeystore,
    }),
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
    navigationMode: Capacitor.isNativePlatform() ? "routed" : undefined,
    openSubscriptionManagement:
      Capacitor.getPlatform() === "ios"
        ? openCapacitorSubscriptionManagement
        : undefined,
    probeApiNetworkFailures: true,
    readNativeBuildNumber: Capacitor.isNativePlatform()
      ? readNativeBuildNumber
      : undefined,
    showTestSystemWarning:
      import.meta.env.VITE_SHOW_TEST_SYSTEM_WARNING === "true",
    subscribeHostConnection,
    subscribeKeyboardVisibility: Capacitor.isNativePlatform()
      ? subscribeCapacitorKeyboardVisibility
      : undefined,
    wsUrl,
  });

  syncStatusBarWithTheme();

  renderApp(createRoot(elem), { hostConfig });
}
