import { expect, test } from "bun:test";
import { clearNativeAppCache } from "./clearNativeAppCache";

test("clearNativeAppCache stops background audio, clears background sync, wipes native storage, deletes files, and finishes promptly when purchases reset hangs", async () => {
  const events: string[] = [];
  await clearNativeAppCache({
    clearBackgroundSync: async () => {
      events.push("cleared-bg-sync");
    },
    deleteStagedFiles: async () => {
      events.push("deleted");
    },
    resetPurchases: () => {
      events.push("reset-started");
      return new Promise<void>(() => {});
    },
    resetTimeoutMs: 15,
    stopBackgroundAudio: async () => {
      events.push("stopped-audio");
    },
    wipeNativeStorage: async () => {
      events.push("wiped-native");
    },
  });

  expect(events).toEqual([
    "stopped-audio",
    "cleared-bg-sync",
    "wiped-native",
    "deleted",
    "reset-started",
  ]);
});

test("clearNativeAppCache tolerates synchronous and asynchronous purchases reset failures", async () => {
  let deleted = 0;
  await clearNativeAppCache({
    deleteStagedFiles: async () => {
      deleted += 1;
    },
    resetPurchases: () => {
      throw new Error("already initialized with different configuration");
    },
    resetTimeoutMs: 50,
  });
  await clearNativeAppCache({
    deleteStagedFiles: async () => {
      deleted += 1;
    },
    resetPurchases: () => Promise.reject(new Error("offline")),
    resetTimeoutMs: 50,
  });

  expect(deleted).toBe(2);
});

test("clearNativeAppCache still deletes staged files and resets purchases when native storage wipe rejects", async () => {
  const events: string[] = [];
  await expect(
    clearNativeAppCache({
      deleteStagedFiles: async () => {
        events.push("deleted");
      },
      resetPurchases: async () => {
        events.push("reset");
      },
      resetTimeoutMs: 50,
      wipeNativeStorage: async () => {
        events.push("wipe-failed");
        throw new Error("disk locked");
      },
    }),
  ).rejects.toThrow("disk locked");

  expect(events).toEqual(["wipe-failed", "deleted", "reset"]);
});

test("clearNativeAppCache reports both failures via AggregateError when wipe and staged delete both reject", async () => {
  const events: string[] = [];
  let caught: unknown;
  try {
    await clearNativeAppCache({
      deleteStagedFiles: async () => {
        events.push("delete-failed");
        throw new Error("staged fail");
      },
      resetPurchases: async () => {
        events.push("reset");
      },
      resetTimeoutMs: 50,
      wipeNativeStorage: async () => {
        events.push("wipe-failed");
        throw new Error("wipe fail");
      },
    });
  } catch (error) {
    caught = error;
  }

  expect(events).toEqual(["wipe-failed", "delete-failed", "reset"]);
  expect(caught).toBeInstanceOf(AggregateError);
});

test("clearNativeAppCache continues wiping storage and staged files when clearBackgroundSync rejects", async () => {
  const events: string[] = [];
  await expect(
    clearNativeAppCache({
      clearBackgroundSync: async () => {
        events.push("bg-sync-failed");
        throw new Error("bg clear fail");
      },
      deleteStagedFiles: async () => {
        events.push("deleted");
      },
      resetPurchases: async () => {
        events.push("reset");
      },
      resetTimeoutMs: 50,
      wipeNativeStorage: async () => {
        events.push("wiped-native");
      },
    }),
  ).rejects.toThrow("bg clear fail");

  expect(events).toEqual([
    "bg-sync-failed",
    "wiped-native",
    "deleted",
    "reset",
  ]);
});
