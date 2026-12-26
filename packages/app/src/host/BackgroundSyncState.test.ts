import { afterEach, describe, expect, test } from "bun:test";
import {
  BACKGROUND_SYNC_STORAGE_KEY,
  createBackgroundSyncPreferenceStore,
} from "./BackgroundSyncController";
import {
  deriveBackgroundSyncState,
  INITIAL_BACKGROUND_SYNC_STATE,
  transitionBackgroundSyncState,
} from "./BackgroundSyncState";

afterEach(() => {
  globalThis.localStorage.clear();
});

describe("BackgroundSyncState", () => {
  test("starts disabled by default and enforces PIN-lock mutual exclusion", () => {
    expect(INITIAL_BACKGROUND_SYNC_STATE).toEqual({
      status: "disabled",
      userEnabled: false,
    });
    expect(
      deriveBackgroundSyncState({ pinCodeEnabled: false, userEnabled: false }),
    ).toEqual({ status: "disabled", userEnabled: false });
    expect(
      deriveBackgroundSyncState({ pinCodeEnabled: true, userEnabled: false }),
    ).toEqual({ status: "disabled", userEnabled: false });

    const enabled = transitionBackgroundSyncState(
      INITIAL_BACKGROUND_SYNC_STATE,
      { enabled: true, type: "set-preference" },
    );
    expect(enabled).toEqual({ status: "enabled", userEnabled: true });

    const blocked = transitionBackgroundSyncState(enabled, {
      pinCodeEnabled: true,
      type: "pin-changed",
    });
    expect(blocked).toEqual({ status: "blocked-by-pin", userEnabled: true });

    // Turning user preference off while blocked moves cleanly to disabled.
    expect(
      transitionBackgroundSyncState(blocked, {
        enabled: false,
        type: "set-preference",
      }),
    ).toEqual({ status: "disabled", userEnabled: false });

    // Removing PIN while opted in resumes enabled state.
    expect(
      transitionBackgroundSyncState(blocked, {
        pinCodeEnabled: false,
        type: "pin-changed",
      }),
    ).toEqual({ status: "enabled", userEnabled: true });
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
});
