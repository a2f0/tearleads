import { renderApp } from "app/client";
import { resolveAppHostRuntimeConfig } from "app/host/AppHostConfig";
import { createTelemetryConsent } from "app/host/telemetryConsent";
import { createRoot } from "react-dom/client";
import { configureElectrobunSentry } from "../diagnostics/sentry";
import { createElectrobunHostConfig } from "./electrobunHostConfig";
import { shareTelemetryConsentWithMainProcess } from "./mainProcessTelemetryConsent";
import {
  createElectrobunNativeBridgeClient,
  readElectrobunNativeBridgeConfig,
  resolveElectrobunNativeStorageConfig,
} from "./nativeBridgeClient";

// Fail closed if the Bun main process did not inject the per-launch native
// bridge config; WebView OPFS /worker.js and /engine-worker.js fallbacks are
// retired across all desktop targets.
const nativeStorageConfig = resolveElectrobunNativeStorageConfig(
  readElectrobunNativeBridgeConfig(),
);
const nativeBridgeClient = createElectrobunNativeBridgeClient(
  nativeStorageConfig.token,
);

const elem = document.getElementById("root");
if (!elem) {
  throw new Error("Root element not found");
}

// Shared with web/capacitor via resolveAppHostRuntimeConfig. Defaults to
// localhost:3001 when unset (the desktop dev shell's usual target); reads
// BUN_PUBLIC_API_BASE_URL so a packaged build can point elsewhere, which the
// old hardcoded URL could not.
const { apiBaseUrl, transparencyTrustManifestJson, wsUrl } =
  resolveAppHostRuntimeConfig({
    apiBaseUrl: process.env.BUN_PUBLIC_API_BASE_URL,
    transparencyTrustManifestJson:
      process.env.BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON,
    wsUrl: process.env.BUN_PUBLIC_WS_URL,
  });

// Both processes' reports follow the user's opt-in, which starts off.
const telemetryConsent = createTelemetryConsent();
shareTelemetryConsentWithMainProcess(telemetryConsent);

renderApp(createRoot(elem), {
  hostConfig: createElectrobunHostConfig({
    apiBaseUrl,
    appVersion: process.env.BUN_PUBLIC_APP_VERSION,
    diagnostics: configureElectrobunSentry(telemetryConsent),
    gitSha: process.env.BUN_PUBLIC_GIT_SHA,
    nativeBridgeClient,
    packageVersionsJson: process.env.BUN_PUBLIC_PACKAGE_VERSIONS,
    showTestSystemWarning:
      process.env.BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING === "true",
    telemetryConsent,
    ...(transparencyTrustManifestJson !== undefined
      ? { transparencyTrustManifestJson }
      : {}),
    useNativeKeystore: nativeStorageConfig.nativeKeystore,
    wsUrl,
  }),
});
