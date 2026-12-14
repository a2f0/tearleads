import type { Thumbnails } from "@tearleads/client-sdk";
import { useEffect } from "react";
import {
  loadStoredPreference,
  saveStoredPreference,
} from "../../../utils/storedPreference";

/** Device-wide, like the theme: one choice covers every identity here. */
export const THUMBNAILS_STORAGE_KEY = "tearleads.thumbnails";

/** The device's saved choice; on until the user turns it off. */
export function loadThumbnailsEnabled(): boolean {
  return loadStoredPreference(
    THUMBNAILS_STORAGE_KEY,
    (stored) => stored !== "disabled",
  );
}

const preferenceListeners = new Set<(enabled: boolean) => void>();

export function subscribeThumbnailsEnabled(
  listener: (enabled: boolean) => void,
): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

/** Saves the device's choice and applies it to the running client. */
export function setThumbnailsEnabled(
  thumbnails: Pick<Thumbnails, "setEnabled">,
  enabled: boolean,
): void {
  saveStoredPreference(
    THUMBNAILS_STORAGE_KEY,
    enabled ? "enabled" : "disabled",
  );
  thumbnails.setEnabled(enabled);
  for (const listener of Array.from(preferenceListeners)) {
    try {
      listener(enabled);
    } catch {
      // Listener errors must not starve sibling subscribers.
    }
  }
}

/**
 * Follows a change made in another tab of this origin, which arrives as a
 * `storage` event. A cleared store, as after a device reset, reads as on.
 */
export function useThumbnailPreferenceSync(
  thumbnails: Pick<Thumbnails, "setEnabled">,
): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THUMBNAILS_STORAGE_KEY) {
        thumbnails.setEnabled(loadThumbnailsEnabled());
      }
    };
    window.addEventListener("storage", onStorage);
    // Catch up on a change made before this listened.
    thumbnails.setEnabled(loadThumbnailsEnabled());
    return () => window.removeEventListener("storage", onStorage);
  }, [thumbnails]);
}
