import {
  clearStoredPreference,
  loadStoredPreference,
  saveStoredPreference,
} from "../../utils/storedPreference";
import { type FavoriteRecord, parseFavoriteRecords } from "./favoritesModel";

const FAVORITES_STORAGE_KEY_PREFIX = "tearleads.favorites:v1";
const FAVORITES_SEEDED_KEY_PREFIX = "tearleads.favorites:seeded:v1";

type StorageKeyListener = (next: ReadonlyArray<FavoriteRecord>) => void;

const listenersByKey = new Map<string, Set<StorageKeyListener>>();

/**
 * Storage key for one identity scope's local favorites list.
 * Kept versioned so a future synced settings/favorites layer can migrate or
 * supersede local entries cleanly.
 */
export function getFavoritesStorageKey(scopeId: string): string {
  return `${FAVORITES_STORAGE_KEY_PREFIX}:${scopeId}`;
}

/**
 * Storage key recording which Continuity `(rootId, datasetSha256)` already
 * seeded favorites for `scopeId`, cleared alongside favorites on logout/wipe.
 */
export function getSeededFavoritesMarkerKey(scopeId: string): string {
  return `${FAVORITES_SEEDED_KEY_PREFIX}:${scopeId}`;
}

export function loadLocalFavorites(
  storageKey: string,
): ReadonlyArray<FavoriteRecord> {
  return loadStoredPreference(storageKey, parseFavoriteRecords);
}

function notifyLocalFavoritesListeners(
  storageKey: string,
  next: ReadonlyArray<FavoriteRecord>,
): void {
  const listeners = listenersByKey.get(storageKey);
  if (!listeners) {
    return;
  }

  for (const listener of listeners) {
    listener(next);
  }
}

export function saveLocalFavorites(
  storageKey: string,
  favorites: ReadonlyArray<FavoriteRecord>,
): void {
  saveStoredPreference(storageKey, JSON.stringify(favorites));
  notifyLocalFavoritesListeners(storageKey, favorites);
}

export function clearLocalFavoritesForScope(scopeId: string): void {
  const storageKey = getFavoritesStorageKey(scopeId);
  clearStoredPreference(storageKey);
  clearStoredPreference(getSeededFavoritesMarkerKey(scopeId));
  notifyLocalFavoritesListeners(storageKey, []);
}

export function subscribeLocalFavorites(
  storageKey: string,
  listener: StorageKeyListener,
): () => void {
  let listeners = listenersByKey.get(storageKey);
  if (!listeners) {
    listeners = new Set();
    listenersByKey.set(storageKey, listeners);
  }
  listeners.add(listener);

  const handleStorageEvent = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey) {
      listener(loadLocalFavorites(storageKey));
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorageEvent);
  }

  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      listenersByKey.delete(storageKey);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorageEvent);
    }
  };
}
