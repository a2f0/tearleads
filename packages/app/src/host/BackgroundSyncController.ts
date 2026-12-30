import { createStoredOptInPreference } from "../utils/storedPreference";

/** Per-device opt-in preference key. Always defaults to disabled (`false`). */
export const BACKGROUND_SYNC_STORAGE_KEY = "tearleads.backgroundSync";

/**
 * Self-contained credentials and vault open parameters sealed natively via OS
 * Keychain / Android Keystore so headless background tasks (`BGTaskScheduler`
 * on iOS, `WorkManager` on Android) can open `libtearleads_native` and run
 * `cold_start` without the WebView.
 *
 * Never published while background sync is disabled or PIN lock is enabled.
 */
export interface BackgroundSyncProfile {
  readonly apiOrigin: string;
  readonly appKind: string;
  readonly authToken: string;
  readonly blobKeyBase64: string;
  readonly blobNamespace: string;
  readonly credentialsProtoBase64: string;
  readonly dbName: string;
  readonly deviceId: string;
  readonly issuedAtMs: number;
  readonly signingFingerprint: string;
  readonly sqliteKey: string;
  /** Optional host-pinned Gate 3 transparency trust manifest JSON for headless cold-start sync. */
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string;
}

/** Device-local persisted boolean preference backing background sync opt-in. */
export interface BackgroundSyncPreferenceStore {
  readonly isEnabled: () => boolean;
  readonly setEnabled: (enabled: boolean) => void;
  readonly refresh: () => void;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Native background sync capability (iOS `BGTaskScheduler` + exit grace;
 * Android `WorkManager` + exit grace). Omitted on web and desktop shells.
 */
export interface BackgroundSyncController {
  /** Whether the user has opted this device into background sync (default `false`). */
  readonly isEnabled: () => boolean;
  /** Updates the opt-in preference and synchronizes native scheduling/storage. */
  readonly setEnabled: (enabled: boolean) => Promise<void>;
  /** Re-reads the stored preference, e.g. after storage is cleared on device reset. */
  readonly refresh: () => void;
  /** Subscribes to opt-in preference changes. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Seals and persists the active background sync profile natively and schedules OS background work. */
  readonly publishProfile: (profile: BackgroundSyncProfile) => Promise<void>;
  /** Immediately wipes the sealed native profile, cancels scheduled tasks, and aborts any active run. */
  readonly clearProfile: () => Promise<void>;
  /** Reports the current unflushed outgoing write count for app-backgrounding exit grace. */
  readonly setPendingWriteCount: (count: number) => void;
}

/**
 * Creates a per-device background sync preference store that defaults to
 * disabled (`false`) and stays synchronized across tabs and storage resets.
 */
export function createBackgroundSyncPreferenceStore(): BackgroundSyncPreferenceStore {
  const pref = createStoredOptInPreference(BACKGROUND_SYNC_STORAGE_KEY);
  return {
    isEnabled: pref.enabled,
    refresh: pref.refresh,
    setEnabled: pref.setEnabled,
    subscribe: pref.subscribe,
  };
}

/**
 * Composes native background sync profile/task clearing ahead of `clearNativeCache`
 * for device reset, running both independently so a failure in one never skips the other.
 */
export function combineBackgroundSyncDeviceResetClear(
  controller: Pick<BackgroundSyncController, "clearProfile"> | undefined,
  clearNativeCache: (() => Promise<void>) | undefined,
): (() => Promise<void>) | undefined {
  if (!controller) return clearNativeCache;
  if (!clearNativeCache) return () => controller.clearProfile();
  return async () => {
    const failures: unknown[] = [];
    for (const step of [() => controller.clearProfile(), clearNativeCache]) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "Failed to clear background sync profile and native cache.",
      );
    }
  };
}
