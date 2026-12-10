import { expect, test } from "bun:test";
import { clearNativeAppCache } from "./clearNativeAppCache";

test("clearNativeAppCache wipes native storage, deletes files, and finishes promptly when purchases reset hangs", async () => {
  const events: string[] = [];
  await clearNativeAppCache({
    deleteStagedFiles: async () => {
      events.push("deleted");
    },
    resetPurchases: () => {
      events.push("reset-started");
      return new Promise<void>(() => {});
    },
    resetTimeoutMs: 15,
    wipeNativeStorage: async () => {
      events.push("wiped-native");
    },
  });

  expect(events).toEqual(["wiped-native", "deleted", "reset-started"]);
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
