import {
  type BackgroundSyncController,
  type BackgroundSyncPreferenceStore,
  type BackgroundSyncProfile,
  createBackgroundSyncPreferenceStore,
} from "app/host/BackgroundSyncController";
import {
  BackgroundSync,
  type NativeBackgroundSyncPlugin,
} from "./backgroundSyncPlugin";

/**
 * Native Capacitor {@link BackgroundSyncController} that also exposes whether
 * a sealed background sync profile is actively published so app-backgrounding
 * exit grace can briefly defer `syncSetOnline(false)`.
 */
export interface CapacitorBackgroundSyncController
  extends BackgroundSyncController {
  readonly hasActiveProfile: () => boolean;
}

export interface CreateCapacitorBackgroundSyncControllerOptions {
  readonly plugin?: NativeBackgroundSyncPlugin;
  readonly preferenceStore?: BackgroundSyncPreferenceStore;
}

function normalizePendingWriteCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) {
    return 0;
  }
  return Math.trunc(count);
}

/**
 * Creates the Capacitor mobile {@link CapacitorBackgroundSyncController}.
 *
 * Defaults to disabled (`false`). Serializes native profile publish/clear
 * mutations so an opt-out or PIN-lock clear can never be overwritten by an
 * earlier in-flight publish.
 */
export function createCapacitorBackgroundSyncController(
  options: CreateCapacitorBackgroundSyncControllerOptions = {},
): CapacitorBackgroundSyncController {
  const plugin = options.plugin ?? BackgroundSync;
  const preferenceStore =
    options.preferenceStore ?? createBackgroundSyncPreferenceStore();

  let activeProfilePublished = false;
  let mutationSeq = 0;
  let mutationQueue: Promise<void> = Promise.resolve();
  let lastSentPendingCount: number | null = null;

  const enqueueMutation = (work: () => Promise<void>): Promise<void> => {
    const run = mutationQueue.then(work, work);
    mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const clearNativeProfile = (): Promise<void> => {
    mutationSeq += 1;
    activeProfilePublished = false;
    lastSentPendingCount = null;
    return enqueueMutation(async () => {
      await plugin.clearProfile();
    });
  };

  return {
    clearProfile: clearNativeProfile,
    hasActiveProfile: () =>
      activeProfilePublished && preferenceStore.isEnabled(),
    isEnabled: () => preferenceStore.isEnabled(),
    publishProfile(profile: BackgroundSyncProfile): Promise<void> {
      const seq = ++mutationSeq;
      const profileJson = JSON.stringify(profile);
      return enqueueMutation(async () => {
        if (seq !== mutationSeq || !preferenceStore.isEnabled()) {
          return;
        }
        await plugin.publishProfile({ profileJson });
        if (seq === mutationSeq && preferenceStore.isEnabled()) {
          activeProfilePublished = true;
        }
      });
    },
    refresh() {
      preferenceStore.refresh();
      if (!preferenceStore.isEnabled()) {
        mutationSeq += 1;
        activeProfilePublished = false;
        lastSentPendingCount = null;
      }
    },
    async setEnabled(enabled: boolean): Promise<void> {
      preferenceStore.setEnabled(enabled);
      if (!enabled) {
        await clearNativeProfile();
      }
    },
    setPendingWriteCount(count: number): void {
      const normalized = preferenceStore.isEnabled()
        ? normalizePendingWriteCount(count)
        : 0;
      if (lastSentPendingCount === normalized) {
        return;
      }
      lastSentPendingCount = normalized;
      void plugin
        .setPendingWriteCount({ count: normalized })
        .catch(() => undefined);
    },
    subscribe: (listener) => preferenceStore.subscribe(listener),
  };
}
