import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import type { AppDiagnostics } from "app/host/AppDiagnostics";
import {
  APP_HOST_PROFILES,
  type AppHostConfig,
  type CreateEngineClientOptions,
  createAppBuildInfo,
  createAppHostConfig,
  type DeleteEngineDatabaseOptions,
} from "app/host/AppHostConfig";
import type { TelemetryConsent } from "app/host/telemetryConsent";
import { createElectrobunFileSaver } from "./electrobunFileSaver";
import {
  createElectrobunNativeEngineClient,
  createElectrobunNativeEngineIdentityKeys,
  deleteElectrobunNativeEngineDatabase,
} from "./electrobunNativeEngineClient";
import { resolveElectrobunKeyringHostOptions } from "./electrobunNativeKeystore";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

export interface ElectrobunHostConfigInput {
  readonly apiBaseUrl: string;
  readonly appVersion: string | undefined;
  readonly diagnostics: AppDiagnostics | undefined;
  readonly gitSha: string | undefined;
  readonly nativeBridgeClient: ElectrobunNativeBridgeClient;
  readonly packageVersionsJson: string | undefined;
  readonly showTestSystemWarning?: boolean | undefined;
  readonly telemetryConsent: TelemetryConsent;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly useNativeKeystore: boolean;
  readonly wsUrl: string;
}

/**
 * Composes the desktop Electrobun {@link AppHostConfig}. All desktop platforms
 * run unconditionally on the Bun main-process `libtearleads_native` bridge —
 * never on WebView OPFS workers or `reuseDatabaseWorker`.
 */
export function createElectrobunHostConfig(
  input: ElectrobunHostConfigInput,
): AppHostConfig {
  return createAppHostConfig({
    apiBaseUrl: input.apiBaseUrl,
    // Inert until a packaged release build inlines a desktop DSN: with none
    // resolved this is undefined and the app keeps its local-only System
    // Monitor logging.
    diagnostics: input.diagnostics,
    // Stamped by scripts/lib/withBuildInfoEnv.sh and inlined by the renderer
    // defines in electrobun.config.ts.
    buildInfo: createAppBuildInfo({
      commit: input.gitSha,
      packageVersionsJson: input.packageVersionsJson,
      target: "electrobun",
      version: input.appVersion,
    }),
    // Electrobun's macOS WKWebView implements no print handler, so
    // window.print() silently does nothing there. Printing through the CEF
    // renderer (Windows and Linux) is unverified, so it stays off everywhere.
    disablePrinting: true,
    // The desktop WKWebView has no browser download destination; route small
    // downloads and chunked backup streams through the Bun main process, which
    // writes to ~/Downloads without buffering large archives in renderer RAM.
    createFileSaver: () => createElectrobunFileSaver(input.nativeBridgeClient),
    clearNativeCache: () => input.nativeBridgeClient.wipeStorage(),
    createEngineClient: (options: CreateEngineClientOptions) =>
      createElectrobunNativeEngineClient(input.nativeBridgeClient, {
        ...(input.transparencyTrustManifestJson !== undefined
          ? {
              transparencyTrustManifestJson:
                input.transparencyTrustManifestJson,
            }
          : {}),
        ...options,
      }),
    deleteEngineDatabase: (options: DeleteEngineDatabaseOptions) =>
      deleteElectrobunNativeEngineDatabase(input.nativeBridgeClient, options),
    engineIdentityKeys: createElectrobunNativeEngineIdentityKeys(
      input.nativeBridgeClient,
    ),
    // Wrapping keys live in the OS Keychain / Credential Manager / Linux Secret
    // Service inside the Bun main process (never crossing into the WebView),
    // while LocalKeyringLockProvider keeps PIN locking enabled. Headless Linux
    // without Secret Service uses non-extractable CryptoKey IndexedDB with lazy
    // upgrade migration from pre-existing raw-bytes manifests.
    ...resolveElectrobunKeyringHostOptions({
      bridgeClient: input.nativeBridgeClient,
      useNativeKeystore: input.useNativeKeystore,
    }),
    probeApiNetworkFailures: true,
    profile: APP_HOST_PROFILES.app,
    // Native in-process SQLite over the Bun bridge holds no OPFS
    // SyncAccessHandle locks, so skip browser OPFS worker `terminateNow()`
    // teardown on `pagehide` (`createElectrobunNativeEngineClient` registers
    // its own `pagehide` handler that issues a `keepalive: true` `close` RPC to
    // release the main-process `NativeSyncDriver` and decrypted SQLite handle,
    // and persisted `pageshow` bfcache restores still reload cleanly).
    releaseDatabaseOnPageHide: false,
    showTestSystemWarning: input.showTestSystemWarning,
    // Desktop persistence is backed by the Bun main process's native Rust
    // SQLite3MultipleCiphers bridge under Utils.paths.userData; explicitly
    // select persistent storage rather than relying on browser OPFS feature
    // detection (which WKWebView omits on the main thread).
    storagePersistence: PERSISTENT_STORAGE_POLICY,
    telemetryConsent: input.telemetryConsent,
    ...(input.transparencyTrustManifestJson !== undefined
      ? { transparencyTrustManifestJson: input.transparencyTrustManifestJson }
      : {}),
    wsUrl: input.wsUrl,
  });
}
