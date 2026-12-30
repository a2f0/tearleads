import "./processEnvShim";
import { renderApp } from "app/client";
import {
  browserPasswordKeychainFactory,
  createAppBuildInfo,
  createAppHostConfig,
  resolveAppHostProfile,
  resolveAppHostRuntimeConfig,
} from "app/host/AppHostConfig";
import { createTelemetryConsent } from "app/host/telemetryConsent";
import { createRoot } from "react-dom/client";
import { initializeClickTracking } from "./clickTracking";
import { configureSentry } from "./diagnostics/sentry";
import {
  prepareControllingServiceWorker,
  registerServiceWorkerAfterLoad,
} from "./serviceWorkerRegistration";
import { stripStripeRedirectParams } from "./stripeRedirectParams";
import { createWebDirectCheckout } from "./webDirectCheckout";
import {
  createWebEngineClient,
  createWebEngineIdentityKeys,
  createWebSeedAccountEngineClient,
  deleteWebEngineDatabase,
} from "./webEngineClient";

stripStripeRedirectParams();

const elem = document.getElementById("root");
if (!elem) {
  throw new Error("Root element not found");
}

const { apiBaseUrl, transparencyTrustManifestJson, wsUrl } =
  resolveAppHostRuntimeConfig({
    apiBaseUrl: process.env.BUN_PUBLIC_API_BASE_URL,
    transparencyTrustManifestJson:
      process.env.BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON,
    wsUrl: process.env.BUN_PUBLIC_WS_URL,
  });

// Every collector below follows the user's opt-in, which starts off.
const telemetryConsent = createTelemetryConsent();
const diagnostics = configureSentry(
  {
    dsn: process.env.BUN_PUBLIC_SENTRY_DSN,
    environment: process.env.BUN_PUBLIC_SENTRY_ENVIRONMENT,
    commit: process.env.BUN_PUBLIC_SENTRY_COMMIT,
    variant: process.env.BUN_PUBLIC_APP_VARIANT,
    origin: window.location.origin,
    scriptUrl: import.meta.url,
  },
  telemetryConsent,
);
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    void diagnostics?.dispose();
  });

const appVariant = process.env.BUN_PUBLIC_APP_VARIANT;
const continuityAssetsUrl =
  appVariant === "demo" || process.env.NODE_ENV !== "production"
    ? "/continuity"
    : undefined;

// Only enable local Continuity/Sync-Refusals seeding in non-production builds
// and the dedicated `demo` app variant (whose DemoSeedRunnerProvider seeds the
// local workspace on boot); standard production builds stay locked down.
const allowLocalSeeding = continuityAssetsUrl !== undefined;
const showTestSystemWarning =
  process.env.BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING === "true";

const hostConfig = createAppHostConfig({
  allowLocalSeeding,
  diagnostics,
  apiBaseUrl,
  // Stamped by scripts/lib/withBuildInfoEnv.sh and inlined by `bun build --env`.
  buildInfo: createAppBuildInfo({
    commit: process.env.BUN_PUBLIC_GIT_SHA,
    packageVersionsJson: process.env.BUN_PUBLIC_PACKAGE_VERSIONS,
    target: "web",
    version: process.env.BUN_PUBLIC_APP_VERSION,
  }),
  continuityAssetsUrl,
  createDirectCheckout: createWebDirectCheckout,
  createEngineClient: (options) =>
    createWebEngineClient({
      ...options,
      ...(transparencyTrustManifestJson !== undefined
        ? { transparencyTrustManifestJson }
        : {}),
      ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    }),
  ...(allowLocalSeeding
    ? {
        createSeedAccountEngineClient: () =>
          createWebSeedAccountEngineClient(transparencyTrustManifestJson),
      }
    : {}),
  deleteEngineDatabase: deleteWebEngineDatabase,
  engineIdentityKeys: createWebEngineIdentityKeys(),
  // Chromium browsers can save a recovery key to their password manager when
  // the user asks, and fill it back in on restore; others have no
  // PasswordCredential, so they offer neither.
  createPasswordKeychain: browserPasswordKeychainFactory(),
  navigationMode:
    process.env.BUN_PUBLIC_NAVIGATION_MODE === "windowed"
      ? "windowed"
      : undefined,
  probeApiNetworkFailures: true,
  showTestSystemWarning,
  ...(transparencyTrustManifestJson !== undefined
    ? { transparencyTrustManifestJson }
    : {}),
  wsUrl,
  profile: resolveAppHostProfile(appVariant),
  telemetryConsent,
});

await prepareControllingServiceWorker();

if (import.meta.hot) {
  import.meta.hot.data.root ??= createRoot(elem);
  renderApp(import.meta.hot.data.root, { hostConfig });
} else {
  renderApp(createRoot(elem), { hostConfig });
}

registerServiceWorkerAfterLoad();
initializeClickTracking(
  process.env.NODE_ENV === "production",
  telemetryConsent,
);
