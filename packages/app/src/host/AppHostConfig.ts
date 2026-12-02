import type {
  BlobStoreFactory,
  DirectCheckoutCapability,
  FileSaver,
  LocalKeyring,
  NetworkStatusSource,
  PurchasesCapability,
  WrappingKeyMaterialStorage,
} from "@tearleads/client-sdk";
import type {
  SQLiteRuntime,
  StoragePersistencePolicy,
} from "@tearleads/client-sdk/sqlite";
import type {
  NavigationMode,
  ThemeDefinition,
  WindowingAppWindows,
} from "@tearleads/windowing";
import { APP_THEMES, type ThemeId } from "../theme/themes";
import type { AppBuildInfo } from "./AppBuildInfo";
import type { AppDiagnostics } from "./AppDiagnostics";
import type { CreateFileViewerFn } from "./FileViewer";
import type { CreatePasswordKeychainFn } from "./PasswordKeychain";
import type { CreateScannerFn } from "./Scanner";
import {
  createTelemetryConsent,
  type TelemetryConsent,
} from "./telemetryConsent";

export { createAppBuildInfo } from "./AppBuildInfo";
export { browserPasswordKeychainFactory } from "./browserPasswordKeychain";
export type { FileViewer } from "./FileViewer";
export type {
  PasswordKeychain,
  PasswordKeychainSaveOutcome,
} from "./PasswordKeychain";
export { type Scanner, ScannerPhotoCleanupError } from "./Scanner";

export type CreateSQLiteRuntimeFn = () => SQLiteRuntime;
/** @public */
export type CreateLocalKeyringFn = () => LocalKeyring;
export type CreatePurchasesFn = () => PurchasesCapability;

/**
 * Builds the platform's file-saver — the "download" action. Only shells whose
 * WebView has no browser download destination supply one: Capacitor writes the
 * bytes and opens the native share sheet, Electrobun writes to the user's
 * Downloads folder. When omitted (web, tests) the app falls back to the browser
 * saver (a hidden `<a download>` click). See {@link FileSaver}.
 */
type CreateFileSaverFn = () => FileSaver;

/**
 * Builds the platform's connectivity source. Only shells whose runtime cannot
 * trust `navigator.onLine` supply one — chiefly Capacitor, whose Android
 * WebView routinely reports offline while the device is connected. When
 * omitted the app falls back to the browser source (`navigator.onLine` plus
 * the window `online`/`offline` events).
 */
export type CreateNetworkStatusFn = () => NetworkStatusSource;

/**
 * Subscribes to native connection-validity boundaries. Capacitor supplies this
 * for app resumes and transport changes because an iOS WebView can retain a
 * WebSocket that reports `OPEN` after its underlying path has died.
 */
export type SubscribeConnectionRefreshFn = (listener: () => void) => () => void;
/** Supplies native keyboard state when WebView resizing hides viewport changes. */
export type SubscribeKeyboardVisibilityFn = (
  listener: (visible: boolean) => void,
) => () => void;

/**
 * Builds the platform's direct card-checkout capability (issue #1654). Only
 * the web shell supplies one; elsewhere billing falls back to the
 * provider-hosted purchase flow.
 */
type CreateDirectCheckoutFn = () => DirectCheckoutCapability;

/**
 * Reads the native application's build number at runtime — Android's
 * `versionCode`, iOS's `CFBundleVersion`. Unlike {@link AppBuildInfo}'s
 * `version` and `commit`, the build number is not a build-time value a bundler
 * can inline: the release tooling (fastlane) stamps it into the native project,
 * so only the native shells know it and only at runtime. Capacitor supplies one
 * backed by `@capacitor/app`'s `App.getInfo()`; when omitted (web, electrobun,
 * tests) the Environment tab reports the build number as unknown.
 */
export type ReadNativeBuildNumberFn = () => Promise<string>;

/**
 * Opens the platform's subscription-management experience for a provider URL.
 * Native shells may replace a store URL with first-party UI (for example,
 * StoreKit's sandbox-aware sheet on iOS); browser shells omit the capability
 * and let the billing view open the URL directly. The result distinguishes a
 * dismissed native sheet, after which billing should refresh, from an external
 * handoff that cannot have changed billing before this promise resolves.
 */
export type OpenSubscriptionManagementFn = (
  managementUrl: string,
) => Promise<"external-opened" | "native-closed">;

export type PaneRuntimePolicy = "shared" | "isolated";

export interface AppHostFeatureFlags {
  /**
   * Derive an identity key pair (signing + encapsulation keys) automatically on
   * boot when none exists, instead of waiting for the user to click "Generate
   * Key Pair". Gated on the local keychain being unlocked and the initial
   * persisted-identity restore having settled, so a returning user's stored
   * identity is restored rather than clobbered by a freshly generated one.
   */
  readonly autoGenerateIdentity: boolean;
  /**
   * Register the current identity automatically as soon as it is registerable
   * (key pair present, root container bootstrapped, not yet registered),
   * provisioning the org and logging the user in without a manual "Register".
   */
  readonly autoRegisterIdentity: boolean;
  readonly explorerPeerSharing: boolean;
  readonly panePeerUserIds: boolean;
  /**
   * Offer creation or passphrase recovery on first launch. Creation asks
   * "What should we call you?" before deriving keys and uses the answer for
   * the personal org, roster entry, and self contact. Only applies with
   * {@link autoGenerateIdentity} and {@link autoRegisterIdentity}; the demo
   * names its peers itself.
   */
  readonly promptAccountName: boolean;
  /**
   * Seed friendly peer identities on boot: auto-import the opposite pane's peer
   * as a contact (nicknamed by its peer label), name the self "You" contact and
   * the bootstrapped personal org after the pane's peer label ("Peer 1"/"Peer
   * 2" / "Peer 1's Org"). Demo-only sugar so the two-pane demo reads as two
   * named people rather than raw key fingerprints; the regular app leaves this
   * off and keeps the neutral "Personal Org" / "You" defaults and the manual
   * contact-import flow.
   */
  readonly seedPeerIdentities: boolean;
}

export interface AppHostProfile {
  readonly defaultSplit: boolean;
  readonly features: AppHostFeatureFlags;
  readonly paneRuntimePolicy: PaneRuntimePolicy;
  /**
   * The layout when neither the host nor the user's switch forces one. The
   * demo prefers windows, for its side-by-side peers, wherever the screen can
   * show them; the regular app opens in the routed (iPad / phone) shell.
   */
  readonly preferredNavigationMode: NavigationMode;
  /**
   * The color themes the footer switch cycles, in order. Each needs a token
   * block in @tearleads/ui (see theme/themes.ts).
   */
  readonly themes: readonly ThemeDefinition<ThemeId>[];
  /**
   * The system tray apps this deployment starts on or off, by tray app id,
   * over each app's own default (see tray-apps/registry.ts). The user's own
   * choice in the tray or Settings still wins.
   */
  readonly trayDefaults?: Readonly<Record<string, boolean>> | undefined;
  /** How new windows open in the windowed layout, such as maximized. */
  readonly windows?: WindowingAppWindows | undefined;
}

// Registry of named host profiles. The registry key IS the variant id, so
// adding a product variant is a single entry here — no new package, no union to
// widen, no env branch to extend. Selection happens via resolveAppHostProfile.
export const APP_HOST_PROFILES = {
  app: {
    defaultSplit: false,
    features: {
      autoGenerateIdentity: true,
      autoRegisterIdentity: true,
      explorerPeerSharing: false,
      panePeerUserIds: false,
      promptAccountName: true,
      seedPeerIdentities: false,
    },
    paneRuntimePolicy: "shared",
    preferredNavigationMode: "routed",
    themes: APP_THEMES,
  },
  demo: {
    defaultSplit: true,
    features: {
      autoGenerateIdentity: true,
      autoRegisterIdentity: true,
      explorerPeerSharing: true,
      panePeerUserIds: true,
      promptAccountName: false,
      seedPeerIdentities: true,
    },
    paneRuntimePolicy: "isolated",
    preferredNavigationMode: "windowed",
    themes: APP_THEMES,
    // The demo shows its two peers side by side in windows, so its tray
    // leaves out the switch to the routed layout until the visitor turns it on.
    trayDefaults: { "navigation-mode": false },
    // Each peer's pane is half the screen, so an app opens filling its pane;
    // restoring a window lays it out at its usual size.
    windows: { maximized: true },
  },
  // The screenshot run imports a fixed identity that the CLI already registered
  // and seeded. Suppress only the automatic registration step, so the throwaway
  // first-boot identity never registers its own account; the Playwright
  // harness logs in once the fixed identity is imported.
  screenshot: {
    defaultSplit: false,
    features: {
      autoGenerateIdentity: true,
      autoRegisterIdentity: false,
      explorerPeerSharing: false,
      panePeerUserIds: false,
      promptAccountName: false,
      seedPeerIdentities: false,
    },
    paneRuntimePolicy: "shared",
    preferredNavigationMode: "routed",
    themes: APP_THEMES,
  },
} satisfies Record<string, AppHostProfile>;

type AppHostVariant = keyof typeof APP_HOST_PROFILES;

const DEFAULT_APP_HOST_PROFILE: AppHostProfile = APP_HOST_PROFILES.app;

function isKnownAppHostVariant(variant: string): variant is AppHostVariant {
  return Object.hasOwn(APP_HOST_PROFILES, variant);
}

/**
 * Resolves a host profile from a variant id (e.g. `BUN_PUBLIC_APP_VARIANT`). An
 * unset variant — `undefined`, or the empty string some bundlers emit for an
 * unset env var — falls back to the default `app` profile; an unknown non-empty
 * variant throws rather than silently degrading, so a misconfigured deploy fails
 * loudly instead of shipping the wrong variant to a domain.
 */
export function resolveAppHostProfile(
  variant: string | undefined,
): AppHostProfile {
  if (variant === undefined || variant === "") {
    return DEFAULT_APP_HOST_PROFILE;
  }
  if (!isKnownAppHostVariant(variant)) {
    throw new Error(`Unknown app host variant: ${variant}`);
  }
  return APP_HOST_PROFILES[variant];
}

/** @public */
export interface AppHostConfigOptions {
  readonly apiBaseUrl: string;
  /** Web destination for public identity links on custom native deployments. */
  readonly identityLinkWebUrl?: string | undefined;
  readonly diagnostics?: AppDiagnostics | undefined;
  /**
   * Build identity for the running bundle. Omitted by tests and by any shell
   * that does not stamp one; the Environment tab reports it as unknown rather
   * than hiding the row, so a support report never looks like it was captured
   * from a build that simply has no version.
   */
  readonly buildInfo?: AppBuildInfo | undefined;
  /**
   * Device reset: removes files the shell staged outside WebView storage.
   * Capacitor supplies one for the decrypted share and preview copies it keeps
   * in the native cache directory; shells that stage nothing omit it.
   */
  readonly clearNativeCache?: (() => Promise<void>) | undefined;
  readonly createBlobStore?: BlobStoreFactory | undefined;
  readonly createLocalKeyring?: CreateLocalKeyringFn | undefined;
  /**
   * In-app purchases capability (RevenueCat) for org sync billing. Platform
   * shells with a purchases provider inject a real implementation; when
   * omitted the app falls back to the unavailable stub.
   */
  readonly createPurchases?: CreatePurchasesFn | undefined;
  readonly createDirectCheckout?: CreateDirectCheckoutFn | undefined;
  readonly createFileSaver?: CreateFileSaverFn | undefined;
  readonly createFileViewer?: CreateFileViewerFn | undefined;
  readonly createNetworkStatus?: CreateNetworkStatusFn | undefined;
  /**
   * The platform's password keychain. A recovery key is saved to it only when
   * the user asks (Save to Password Manager, behind the typed acknowledgement),
   * never on its own, and restore forms can fill a passphrase from it.
   * Shells whose platform can show its own save prompt supply one: browsers
   * with the Credential Management API's `PasswordCredential`, Android's
   * Credential Manager, and iCloud Keychain on iOS. Elsewhere it is omitted
   * and no save is offered.
   */
  readonly createPasswordKeychain?: CreatePasswordKeychainFn | undefined;
  readonly createScanner?: CreateScannerFn | undefined;
  readonly subscribeConnectionRefresh?:
    | SubscribeConnectionRefreshFn
    | undefined;
  readonly subscribeKeyboardVisibility?:
    | SubscribeKeyboardVisibilityFn
    | undefined;
  readonly createSQLiteRuntime?: CreateSQLiteRuntimeFn | undefined;
  readonly disableLocalIdentityPersistence?: boolean | undefined;
  /**
   * Hides print actions, for shells whose WebView may ignore `window.print()`
   * so that a print would silently do nothing: Capacitor's native WebViews and
   * Electrobun's macOS WKWebView implement no print handler.
   */
  readonly disablePrinting?: boolean | undefined;
  readonly localIdentityNamespace?: string | undefined;
  /**
   * How the local keyring's IndexedDB wrapping key is persisted. WebView shells
   * (Capacitor, Electrobun) pass `"raw-bytes"` because WKWebView cannot
   * structured-clone a CryptoKey; browsers leave it unset for the default
   * non-extractable CryptoKey.
   *
   * Prefer this over supplying {@link AppHostConfigOptions.createLocalKeyring}
   * for that purpose. Overriding the whole factory takes keyring construction
   * away from `LocalKeyringLockProvider`, which disables PIN locking outright;
   * declaring only the mode leaves the provider in charge, so a WebView shell
   * keeps PIN locking while still getting the record shape it needs.
   */
  readonly localKeyringKeyMaterialStorage?:
    | WrappingKeyMaterialStorage
    | undefined;
  readonly navigationMode?: NavigationMode | undefined;
  readonly openSubscriptionManagement?:
    | OpenSubscriptionManagementFn
    | undefined;
  /**
   * Classify failed API fetches with a rate-limited follow-up probe of the API
   * origin (see `TearleadsOptions.probeApiNetworkFailures`). Every shipped
   * shell sets it; tests leave it off so a probe never meets their mock server.
   */
  readonly probeApiNetworkFailures?: boolean | undefined;
  readonly profile?: AppHostProfile | undefined;
  readonly readNativeBuildNumber?: ReadNativeBuildNumberFn | undefined;
  /**
   * Reuse one long-lived SQLite worker across identity (database) switches by
   * closing the current database and re-initializing the same worker onto the
   * next one, instead of tearing the worker down and constructing a new one.
   * Only native WebView shells (Capacitor) set this, and only alongside a
   * dedicated worker: constructing a *second* worker fails on a WebView (a
   * cross-tab owner re-election never answers `init`; a fresh dedicated module
   * Worker errors on construction), which wedged provisioning of a second local
   * identity. The multi-tab web shell keeps the default cross-tab teardown.
   */
  readonly reuseDatabaseWorker?: boolean | undefined;
  /**
   * How the local SQLite database and OPFS blob store are persisted. When
   * omitted, {@link DatabaseProvider} auto-detects (persistent OPFS-SAHPool
   * when OPFS is available, in-memory otherwise). Platform shells that always
   * have OPFS can pass `PERSISTENT_STORAGE_POLICY` explicitly.
   */
  readonly storagePersistence?: StoragePersistencePolicy | undefined;
  /**
   * The device's anonymous-telemetry choice, which the shell's collectors
   * follow. Shells create it before their collectors; when omitted, as in
   * tests, the config makes one over the same stored preference.
   */
  readonly telemetryConsent?: TelemetryConsent | undefined;
  readonly wsUrl: string;
}

/**
 * The app's resolved host configuration: {@link AppHostConfigOptions} with the
 * profile and telemetry consent defaulted. A plain object built by
 * {@link createAppHostConfig}.
 */
export interface AppHostConfig
  extends Omit<AppHostConfigOptions, "profile" | "telemetryConsent"> {
  readonly profile: AppHostProfile;
  readonly telemetryConsent: TelemetryConsent;
  /**
   * Returns a copy with key-presence semantics: spread copies explicit
   * `undefined`, letting callers reset fields like `localIdentityNamespace`
   * without repeating full reconstruction at clone sites.
   */
  readonly withOverrides: (
    overrides: Partial<AppHostConfigOptions>,
  ) => AppHostConfig;
}

export function createAppHostConfig(
  options: AppHostConfigOptions,
): AppHostConfig {
  return {
    ...options,
    profile: options.profile ?? DEFAULT_APP_HOST_PROFILE,
    telemetryConsent: options.telemetryConsent ?? createTelemetryConsent(),
    // Receiver-based on purpose: a spread-composed copy (`{ ...config, extra }`)
    // carries this method along, and cloning must read the copy's own fields —
    // a closure over this factory's inputs would silently drop the additions.
    withOverrides(this: AppHostConfig, overrides) {
      return createAppHostConfig({ ...this, ...overrides });
    },
  };
}

export function resolveEventsWebSocketUrl(
  apiBaseUrl: string,
  configuredWsUrl?: string | undefined,
): string {
  const currentLocationHref = globalThis.location?.href ?? "http://localhost/";
  const base = currentLocationHref.replace(/^http/iu, "ws");

  if (configuredWsUrl) {
    return new URL(configuredWsUrl, base).toString();
  }

  const url = new URL(apiBaseUrl.replace(/^http/iu, "ws"), base);
  url.pathname = `${url.pathname.replace(/\/$/u, "")}/events`;
  return url.toString();
}

/**
 * Backend URL used when no target inlines one. Each shell resolves to this in
 * dev so `bun run dev` works against a local API with no env setup.
 */
const DEV_API_BASE_URL = "http://localhost:3001";

/** @public */
export interface AppHostRuntimeInput {
  /** Raw, possibly-unset backend URL inlined by the target's bundler. */
  readonly apiBaseUrl: string | undefined;
  /** Raw, possibly-unset websocket override; defaults to the events path of {@link apiBaseUrl}. */
  readonly wsUrl?: string | undefined;
}

/** @public */
export interface ResolvedAppHostRuntime {
  readonly apiBaseUrl: string;
  readonly wsUrl: string;
}

/**
 * The one place every platform shell turns its inlined env into the backend
 * `{ apiBaseUrl, wsUrl }` pair. The three targets each read env through a
 * different bundler — Vite `import.meta.env.VITE_*` for capacitor, `bun build
 * --env` for web and electrobun — so the raw read has to stay at each entry
 * point, but the *policy* (the shared dev default and the websocket derivation)
 * lives here so the targets cannot drift. It replaces three divergent inline
 * resolutions: capacitor threw on an unset URL, web fell back to localhost, and
 * electrobun hardcoded localhost with no way to point elsewhere.
 *
 * A blank value (bundlers emit `""` as often as `undefined` for an unset var)
 * collapses to the dev default. Release safety — refusing to ship a build aimed
 * at a laptop's LAN address like `10.0.1.10:8085` — is enforced at build time by
 * the store-release scripts (`scripts/release/*Release.sh`, via `releaseGuards.sh`)
 * and the fastlane `ensure_release_*_capacitor_sync!` server.url guards, not
 * here, because the web bundle is byte-identical across a capacitor debug and
 * release build and so cannot tell at runtime which one it is.
 */
export function resolveAppHostRuntimeConfig(
  input: AppHostRuntimeInput,
): ResolvedAppHostRuntime {
  const apiBaseUrl = (input.apiBaseUrl ?? "").trim() || DEV_API_BASE_URL;
  const configuredWsUrl = (input.wsUrl ?? "").trim() || undefined;
  return {
    apiBaseUrl,
    wsUrl: resolveEventsWebSocketUrl(apiBaseUrl, configuredWsUrl),
  };
}
