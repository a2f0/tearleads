import { describe, expect, test } from "bun:test";
import type {
  BackgroundSyncPreferenceStore,
  BackgroundSyncProfile,
} from "app/host/BackgroundSyncController";
import type { NativeBackgroundSyncPlugin } from "./backgroundSyncPlugin";
import { createCapacitorBackgroundSyncController } from "./capacitorBackgroundSync";

function createMemoryPreferenceStore(
  initial = false,
): BackgroundSyncPreferenceStore & {
  readonly setExternal: (v: boolean) => void;
} {
  let enabled = initial;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
  return {
    isEnabled: () => enabled,
    refresh: () => notify(),
    setEnabled(next) {
      if (enabled === next) return;
      enabled = next;
      notify();
    },
    setExternal(next) {
      enabled = next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const SAMPLE_PROFILE: BackgroundSyncProfile = {
  apiOrigin: "https://api.example.test",
  appKind: "documents",
  authToken: "token-1",
  blobKeyBase64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  blobNamespace: "ns-1",
  credentialsProtoBase64: "AQID",
  dbName: "vault-1",
  deviceId: "device-1",
  issuedAtMs: 1_700_000_000_000,
  signingFingerprint: "fp-alice",
  sqliteKey: "sqlite-key-1",
  userId: "user-1",
};

function createStubPlugin(): {
  readonly calls: string[];
  readonly pendingCounts: number[];
  readonly plugin: NativeBackgroundSyncPlugin;
  readonly publishedJsons: string[];
} {
  const calls: string[] = [];
  const pendingCounts: number[] = [];
  const publishedJsons: string[] = [];
  const plugin: NativeBackgroundSyncPlugin = {
    async clearProfile() {
      calls.push("clearProfile");
    },
    async getStatus() {
      return {
        hasProfile: publishedJsons.length > 0,
        pendingWriteCount: pendingCounts.at(-1) ?? 0,
        phase: "idle",
      };
    },
    async publishProfile({ profileJson }) {
      calls.push("publishProfile");
      publishedJsons.push(profileJson);
    },
    async setPendingWriteCount({ count }) {
      pendingCounts.push(count);
    },
  };
  return { calls, pendingCounts, plugin, publishedJsons };
}

describe("createCapacitorBackgroundSyncController", () => {
  test("defaults to disabled, skips publish while disabled, and clears native state on opt-out", async () => {
    const preferenceStore = createMemoryPreferenceStore(false);
    const { calls, pendingCounts, plugin, publishedJsons } = createStubPlugin();
    const controller = createCapacitorBackgroundSyncController({
      plugin,
      preferenceStore,
    });

    expect(controller.isEnabled()).toBe(false);
    expect(controller.hasActiveProfile()).toBe(false);

    // Stale publish while disabled is a no-op and never activates defer-suspend.
    await controller.publishProfile(SAMPLE_PROFILE);
    expect(calls).toEqual([]);
    expect(controller.hasActiveProfile()).toBe(false);

    // Pending writes while disabled always clamp to 0 and deduplicate.
    controller.setPendingWriteCount(7);
    controller.setPendingWriteCount(9);
    expect(pendingCounts).toEqual([0]);

    // Opting in allows publishProfile and pending write reporting.
    await controller.setEnabled(true);
    expect(controller.isEnabled()).toBe(true);
    expect(controller.hasActiveProfile()).toBe(false);

    await controller.publishProfile(SAMPLE_PROFILE);
    expect(calls).toEqual(["publishProfile"]);
    expect(JSON.parse(publishedJsons[0] ?? "{}")).toEqual(SAMPLE_PROFILE);
    expect(controller.hasActiveProfile()).toBe(true);

    controller.setPendingWriteCount(3.9);
    controller.setPendingWriteCount(3);
    controller.setPendingWriteCount(-2);
    expect(pendingCounts).toEqual([0, 3, 0]);

    // Opting out immediately marks inactive and clears native profile.
    await controller.setEnabled(false);
    expect(controller.isEnabled()).toBe(false);
    expect(controller.hasActiveProfile()).toBe(false);
    expect(calls).toEqual(["publishProfile", "clearProfile"]);
  });

  test("serializes opt-out clear after an in-flight publish so native storage always ends cleared", async () => {
    const preferenceStore = createMemoryPreferenceStore(true);
    const events: string[] = [];
    let resolvePublish: (() => void) | undefined;
    const plugin: NativeBackgroundSyncPlugin = {
      async clearProfile() {
        events.push("clearProfile");
      },
      async getStatus() {
        return { hasProfile: false, pendingWriteCount: 0, phase: "idle" };
      },
      publishProfile() {
        events.push("publishStart");
        return new Promise<void>((resolve) => {
          resolvePublish = () => {
            events.push("publishDone");
            resolve();
          };
        });
      },
      async setPendingWriteCount() {},
    };

    const controller = createCapacitorBackgroundSyncController({
      plugin,
      preferenceStore,
    });

    const publishPromise = controller.publishProfile(SAMPLE_PROFILE);
    // Let the queued publish enter plugin.publishProfile before opting out.
    await Promise.resolve();
    expect(events).toEqual(["publishStart"]);

    const disablePromise = controller.setEnabled(false);
    expect(controller.isEnabled()).toBe(false);
    expect(controller.hasActiveProfile()).toBe(false);

    resolvePublish?.();
    await Promise.all([publishPromise, disablePromise]);

    expect(events).toEqual(["publishStart", "publishDone", "clearProfile"]);
    expect(controller.hasActiveProfile()).toBe(false);

    // Same-tick opt-out skips a queued publish that has not started yet.
    events.length = 0;
    await controller.setEnabled(true);
    const skippedPublish = controller.publishProfile(SAMPLE_PROFILE);
    const immediateDisable = controller.setEnabled(false);
    await Promise.all([skippedPublish, immediateDisable]);
    expect(events).toEqual(["clearProfile"]);
    expect(controller.hasActiveProfile()).toBe(false);
  });

  test("refresh resets activeProfilePublished after external storage wipe", async () => {
    const preferenceStore = createMemoryPreferenceStore(true);
    const { plugin } = createStubPlugin();
    const controller = createCapacitorBackgroundSyncController({
      plugin,
      preferenceStore,
    });
    let notifications = 0;
    const unsub = controller.subscribe(() => {
      notifications += 1;
    });

    await controller.publishProfile(SAMPLE_PROFILE);
    expect(controller.hasActiveProfile()).toBe(true);

    preferenceStore.setExternal(false);
    controller.refresh();
    expect(controller.isEnabled()).toBe(false);
    expect(controller.hasActiveProfile()).toBe(false);
    expect(notifications).toBe(1);
    unsub();
  });
});
