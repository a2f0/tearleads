import type {
  BlobStoreFactory,
  DirectCheckoutCapability,
  EngineClient,
  EngineIdentityKeys,
  FileSaver,
  LocalKeyring,
  LocalKeyringManifestStore,
  NetworkStatusSource,
  PurchasesCapability,
  WrappingKeyKeystore,
  WrappingKeyMaterialStorage,
} from "@tearleads/client-sdk";
import type {
  EngineWaitReason,
  StoragePersistencePolicy,
} from "@tearleads/client-sdk/sqlite";
import type { NavigationMode } from "@tearleads/windowing";
import type { AppBuildInfo } from "./AppBuildInfo";
import type { AppDiagnostics } from "./AppDiagnostics";
import {
  APP_HOST_PROFILES,
  type AppHostProfile,
  DEFAULT_APP_HOST_PROFILE,
  resolveAppHostProfile,
} from "./AppHostProfile";
import type { BackgroundAudioPlayer } from "./BackgroundAudioPlayer";
import type { BackgroundSyncController } from "./BackgroundSyncController";
import type { CreateFileViewerFn } from "./FileViewer";
import type { CreatePasswordKeychainFn } from "./PasswordKeychain";
import type { CreateScannerFn } from "./Scanner";
import {
  createTelemetryConsent,
  type TelemetryConsent,
} from "./telemetryConsent";

export { createAppBuildInfo } from "./AppBuildInfo";
export type {
  BackgroundAudioPlayer,
  BackgroundAudioSnapshot,
  BackgroundAudioTrack,
} from "./BackgroundAudioPlayer";
export type { BackgroundSyncController } from "./BackgroundSyncController";
export { browserPasswordKeychainFactory } from "./browserPasswordKeychain";
export type { FileViewer } from "./FileViewer";
export type {
  PasswordKeychain,
  PasswordKeychainSaveOutcome,
} from "./PasswordKeychain";
export { type Scanner, ScannerPhotoCleanupError } from "./Scanner";
export { APP_HOST_PROFILES, type AppHostProfile, resolveAppHostProfile };

/** @public */
export interface CreateEngineClientOptions {
  /** Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`, `seedLocalSyncRefusals`). */
  readonly allowLocalSeeding?: boolean | undefined;
  /** Optional explicit 32-byte AES-256-GCM key for encrypted local blobs. */
  readonly blobKey?: Uint8Array | undefined;
  /** Optional blob namespace (defaults to `scopeKey`). */
  readonly blobNamespace?: string | undefined;
  readonly dbName: string;
  /**
   * Database encryption key. Persistent opens (`persistence: "opfs-sahpool"`)
   * MUST supply a canonical 32-byte base64 (`LocalKeyring.sqliteKey`) or
   * 64-character hex key so web and native (`SQLite3MultipleCiphers`) hosts
   * enforce identical key format validation.
   */
  readonly key: string;
  /** Reports why the engine does not serve this tab, and `null` once it does. */
  readonly onEngineWait?:
    | ((reason: EngineWaitReason | null) => void)
    | undefined;
  readonly persistence: "memory" | "opfs-sahpool";
  readonly runtimePeerSeed?: string | undefined;
  readonly scopeKey: string;
}
/** @public */
export type CreateEngineClientFn = (
  options: CreateEngineClientOptions,
) => Promise<EngineClient>;
/** @public */
export interface DeleteEngineDatabaseOptions {
  readonly dbName: string;
  readonly persistence: "memory" | "opfs-sahpool";
  readonly scopeKey: string;
}
/** @public */
export type DeleteEngineDatabaseFn = (
  options: DeleteEngineDatabaseOptions,
) => Promise<void>;
/** @public */
export type CreateLocalKeyringFn = () => LocalKeyring;
/** @public */
export type CreateLocalKeyringManifestStoreFn = () => LocalKeyringManifestStore;
/** @public */
export type CreateWrappingKeyKeystoreFn = () => WrappingKeyKeystore;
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
 * A change to whether the host's connections can be trusted:
 * - `suspended`: the app left the foreground, where the OS can withhold its
 *   network, so sync pauses instead of failing.
 * - `resumed`: the app returned to the foreground.
 * - `path-changed`: the network path changed, for example Wi-Fi to cellular.
 */
export type HostConnectionEvent = "path-changed" | "resumed" | "suspended";

/**
 * Subscribes to native connection boundaries. Capacitor supplies this because
 * an iOS WebView can retain a WebSocket that reports `OPEN` after its
 * underlying path has died, and Android withholds a background app's network.
 */
export type SubscribeHostConnectionFn = (
  listener: (event: HostConnectionEvent) => void,
) => () => void;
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

/** @public */
export interface AppHostConfigOptions {
  readonly apiBaseUrl: string;
  /** Native background audio player (iOS AVPlayer / Android Media3); omitted on web. */
  readonly backgroundAudioPlayer?: BackgroundAudioPlayer | undefined;
  /** Native mobile background sync controller (iOS BGTaskScheduler / Android WorkManager); omitted on web/desktop. */
  readonly backgroundSyncController?: BackgroundSyncController | undefined;
  /** Web destination for public identity links on custom native deployments. */
  readonly identityLinkWebUrl?: string | undefined;
  readonly diagnostics?: AppDiagnostics | undefined;
  /**
   * Build identity for the running bundle, which every shell stamps with
   * {@link createAppBuildInfo}. Its target says which shell this is, so the
   * device descriptor an install seals depends on it; a commit or version the
   * bundler left out reads as unknown.
   */
  readonly buildInfo: AppBuildInfo;
  /**
   * Device reset: removes files the shell staged outside WebView storage.
   * Capacitor supplies one for the decrypted share and preview copies it keeps
   * in the native cache directory; shells that stage nothing omit it.
   */
  readonly clearNativeCache?: (() => Promise<void>) | undefined;
  /**
   * Base URL for same-origin static Continuity seed assets (for example
   * `"/continuity"` on the demo web build and local dev server). Omitted on
   * hosts that do not publish the Continuity dataset.
   */
  readonly continuityAssetsUrl?: string | undefined;
  readonly createBlobStore?: BlobStoreFactory | undefined;
  /**
   * Opens the host's reactive Rust {@link EngineClient} backed by either the
   * browser `/engine-worker.js` Dedicated Worker (`app-web`) or the native
   * `libtearleads_native` C-ABI host (`app-electrobun`, `app-capacitor`).
   */
  readonly createEngineClient?: CreateEngineClientFn | undefined;
  /**
   * Deletes an unopened (non-active) Rust engine database and its encrypted
   * local blobs when purging another local identity.
   */
  readonly deleteEngineDatabase?: DeleteEngineDatabaseFn | undefined;
  /**
   * Creates the keys of an identity in the engine, and derives them from a
   * recovery key, before the identity has a database.
   */
  readonly engineIdentityKeys: EngineIdentityKeys;
  readonly createLocalKeyring?: CreateLocalKeyringFn | undefined;
  /**
   * Optional manifest persistence backend for the local keyring. When omitted,
   * `LocalKeyringLockProvider` uses the default browser IndexedDB/localStorage
   * manifest store. Supplying this (with or without
   * {@link createWrappingKeyKeystore}) keeps optional PIN locking enabled.
   * Should return a fresh closeable handle (or a handle whose `close()` is an
   * idempotent no-op), because `createLocalKeyring().close()` closes the
   * manifest store it owns while `LocalKeyringLockProvider` leaves host-supplied
   * probe stores open across React StrictMode remounts.
   */
  readonly createLocalKeyringManifestStore?:
    | CreateLocalKeyringManifestStoreFn
    | undefined;
  /**
   * Host-supplied wrapping-key keystore (for example OS Keychain / Credential
   * Manager in Electrobun or iOS Keychain / Android Keystore in Capacitor) so
   * wrapping keys never enter WebView IndexedDB. Must return a fresh closeable
   * instance per call (`createLocalKeyring().close()` and PIN verification
   * close the keystore they create). `LocalKeyringLockProvider` composes
   * `createPinCodeWrappingKeyKeystore` over this keystore, keeping optional
   * PIN locking enabled. Ignored when {@link createLocalKeyring} is also
   * supplied.
   */
  readonly createWrappingKeyKeystore?: CreateWrappingKeyKeystoreFn | undefined;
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
  readonly subscribeHostConnection?: SubscribeHostConnectionFn | undefined;
  readonly subscribeKeyboardVisibility?:
    | SubscribeKeyboardVisibilityFn
    | undefined;
  /**
   * Whether the Rust engine host permits local Continuity and Sync Refusals
   * fixture seeding (`allowLocalSeeding: true` on engine worker/host startup).
   * Production builds leave this `false`/unset so local seeding stays disabled.
   */
  readonly allowLocalSeeding?: boolean | undefined;
  /**
   * Ephemeral in-memory Rust {@link EngineClient} factory (with
   * `allowLocalSeeding: true`) for each account a manual seed derives from the
   * owner's key in `"rust-engine"` mode.
   */
  readonly createSeedAccountEngineClient?:
    | (() => Promise<EngineClient>)
    | undefined;
  readonly disableLocalIdentityPersistence?: boolean | undefined;
  /**
   * Hides print actions, for shells whose WebView may ignore `window.print()`
   * so that a print would silently do nothing: Capacitor's native WebViews and
   * Electrobun's macOS WKWebView implement no print handler.
   */
  readonly disablePrinting?: boolean | undefined;
  readonly localIdentityNamespace?: string | undefined;
  /**
   * How the fallback IndexedDB wrapping key is persisted when no
   * {@link createWrappingKeyKeystore} is provided. Native shells (Electrobun,
   * Capacitor) should supply {@link createWrappingKeyKeystore} backed by OS
   * Keychain / Android Keystore instead of `"raw-bytes"`; browsers leave both
   * unset for the default non-extractable IndexedDB `CryptoKey`.
   *
   * Prefer this or {@link createWrappingKeyKeystore} over supplying
   * {@link AppHostConfigOptions.createLocalKeyring}: overriding the whole
   * factory takes keyring construction away from `LocalKeyringLockProvider`,
   * which disables PIN locking outright.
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
   * Release the active Rust engine synchronously on `pagehide`. Browser OPFS
   * workers require this so an outgoing or cached page's worker does not keep
   * exclusive OPFS `SyncAccessHandle` locks; native in-process hosts
   * (`app-electrobun`, native `app-capacitor`) have no OPFS worker handles and
   * set this to `false`. Persisted `pageshow` back/forward-cache restores still
   * reload on every host so restored pages never run against handles superseded
   * by a later page or stale in-memory store state. Defaults to `true`.
   */
  readonly releaseDatabaseOnPageHide?: boolean | undefined;
  /**
   * Shows the standing pre-GA deployment warning above the taskbar. Off by
   * default so production store, web, and desktop releases stay clean;
   * staging, demo, and non-production deployments opt in explicitly.
   */
  readonly showTestSystemWarning?: boolean | undefined;
  /**
   * How the local SQLite database and OPFS blob store are persisted. When
   * omitted, {@link AppRuntimeLifecycleProvider} auto-detects (persistent
   * OPFS-SAHPool when OPFS is available, in-memory otherwise). Platform shells
   * that always have OPFS can pass `PERSISTENT_STORAGE_POLICY` explicitly.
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
  extends Omit<
    AppHostConfigOptions,
    "profile" | "showTestSystemWarning" | "telemetryConsent"
  > {
  readonly profile: AppHostProfile;
  readonly showTestSystemWarning: boolean;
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
    showTestSystemWarning: options.showTestSystemWarning ?? false,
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
