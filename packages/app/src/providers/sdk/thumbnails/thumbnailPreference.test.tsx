import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  loadThumbnailsEnabled,
  setThumbnailsEnabled,
  THUMBNAILS_STORAGE_KEY,
  useThumbnailPreferenceSync,
} from "./thumbnailPreference";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function recordingThumbnails() {
  const applied: boolean[] = [];
  return { applied, setEnabled: (enabled: boolean) => applied.push(enabled) };
}

test("thumbnails are on until the device turns them off", () => {
  expect(loadThumbnailsEnabled()).toBe(true);
  const thumbnails = recordingThumbnails();
  setThumbnailsEnabled(thumbnails, false);
  expect(globalThis.localStorage.getItem(THUMBNAILS_STORAGE_KEY)).toBe(
    "disabled",
  );
  expect(loadThumbnailsEnabled()).toBe(false);
  setThumbnailsEnabled(thumbnails, true);
  expect(loadThumbnailsEnabled()).toBe(true);
  expect(thumbnails.applied).toEqual([false, true]);
});

test("the running client follows a choice made in another tab", () => {
  const thumbnails = recordingThumbnails();
  renderHook(() => useThumbnailPreferenceSync(thumbnails));
  expect(thumbnails.applied).toEqual([true]);

  globalThis.localStorage.setItem(THUMBNAILS_STORAGE_KEY, "disabled");
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", { key: THUMBNAILS_STORAGE_KEY }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: "other" }));
  });
  expect(thumbnails.applied).toEqual([true, false]);

  // A cleared store, as after a device reset, reads as on again.
  globalThis.localStorage.clear();
  act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  expect(thumbnails.applied).toEqual([true, false, true]);
});
