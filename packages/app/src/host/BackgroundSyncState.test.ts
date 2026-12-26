import { afterEach, describe, expect, test } from "bun:test";
import {
  BACKGROUND_SYNC_STORAGE_KEY,
  combineBackgroundSyncDeviceResetClear,
  createBackgroundSyncPreferenceStore,
} from "./BackgroundSyncController";
import {
  deriveBackgroundSyncState,
  INITIAL_BACKGROUND_SYNC_STATE,
} from "./BackgroundSyncState";

afterEach(() => {
  globalThis.localStorage.clear();
});

describe("BackgroundSyncState", () => {
  test("starts disabled by default and derives closed state for every opt-in and PIN combination", () => {
    expect(INITIAL_BACKGROUND_SYNC_STATE).toEqual({
      pinCodeEnabled: false,
      status: "disabled",
      userEnabled: false,
    });
    expect(
      deriveBackgroundSyncState({ pinCodeEnabled: false, userEnabled: false }),
    ).toEqual({
      pinCodeEnabled: false,
      status: "disabled",
      userEnabled: false,
    });
    expect(
      deriveBackgroundSyncState({ pinCodeEnabled: true, userEnabled: false }),
    ).toEqual({
      pinCodeEnabled: true,
      status: "disabled",
      userEnabled: false,
    });
    expect(
      deriveBackgroundSyncState({ pinCodeEnabled: false, userEnabled: true }),
    ).toEqual({
      pinCodeEnabled: false,
      status: "enabled",
      userEnabled: true,
    });
    expect(
      deriveBackgroundSyncState({ pinCodeEnabled: true, userEnabled: true }),
    ).toEqual({
      pinCodeEnabled: true,
      status: "blocked-by-pin",
      userEnabled: true,
    });
  });

  test("preference store defaults to disabled, persists changes, and resets on storage clear", () => {
    const store = createBackgroundSyncPreferenceStore();
    expect(store.isEnabled()).toBe(false);

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.setEnabled(true);
    expect(store.isEnabled()).toBe(true);
    expect(globalThis.localStorage.getItem(BACKGROUND_SYNC_STORAGE_KEY)).toBe(
      "enabled",
    );
    expect(notifications).toBe(1);

    globalThis.localStorage.clear();
    store.refresh();
    expect(store.isEnabled()).toBe(false);
    expect(notifications).toBe(2);

    unsubscribe();
  });

  test("combineBackgroundSyncDeviceResetClear awaits clearProfile before clearNativeCache and runs both independently", async () => {
    expect(
      combineBackgroundSyncDeviceResetClear(undefined, undefined),
    ).toBeUndefined();

    const order: string[] = [];
    const combined = combineBackgroundSyncDeviceResetClear(
      {
        async clearProfile() {
          order.push("clearProfile");
          throw new Error("profile wipe failed");
        },
      },
      async () => {
        order.push("clearNativeCache");
      },
    );
    expect(combined).toBeDefined();
    await expect(combined?.()).rejects.toThrow("profile wipe failed");
    expect(order).toEqual(["clearProfile", "clearNativeCache"]);
  });
});
