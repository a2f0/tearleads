import {
  type BackgroundSyncController,
  type BackgroundSyncProfile,
  createBackgroundSyncPreferenceStore,
} from "../../src/host/BackgroundSyncController";

export interface StubBackgroundSyncController extends BackgroundSyncController {
  readonly clearCalls: number;
  readonly pendingWriteCounts: ReadonlyArray<number>;
  readonly publishedProfiles: ReadonlyArray<BackgroundSyncProfile>;
  readonly setEnabledCalls: ReadonlyArray<boolean>;
}

/**
 * Deterministic in-memory {@link BackgroundSyncController} stub backed by the
 * real preference store (`localStorage`, disabled by default) for unit tests.
 */
export function createStubBackgroundSyncController(options?: {
  readonly initialEnabled?: boolean | undefined;
}): StubBackgroundSyncController {
  const preference = createBackgroundSyncPreferenceStore();
  if (options?.initialEnabled !== undefined) {
    preference.setEnabled(options.initialEnabled);
  }
  const publishedProfiles: BackgroundSyncProfile[] = [];
  const pendingWriteCounts: number[] = [];
  const setEnabledCalls: boolean[] = [];
  let clearCalls = 0;

  return {
    get clearCalls() {
      return clearCalls;
    },
    get pendingWriteCounts() {
      return pendingWriteCounts;
    },
    get publishedProfiles() {
      return publishedProfiles;
    },
    get setEnabledCalls() {
      return setEnabledCalls;
    },
    async clearProfile() {
      clearCalls += 1;
    },
    isEnabled: () => preference.isEnabled(),
    async publishProfile(profile) {
      publishedProfiles.push(profile);
    },
    refresh: () => preference.refresh(),
    async setEnabled(enabled) {
      setEnabledCalls.push(enabled);
      preference.setEnabled(enabled);
      if (!enabled) {
        clearCalls += 1;
      }
    },
    setPendingWriteCount(count) {
      pendingWriteCounts.push(count);
    },
    subscribe: (listener) => preference.subscribe(listener),
  };
}
