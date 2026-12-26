// Best-effort localStorage persistence for display preferences (theme, sync
// mode, column visibility, ...). These are app-level settings, not
// per-identity data, so plain localStorage is the right home; unavailable or
// throwing storage degrades to the caller's fallback.

/** Best-effort browser localStorage; null when unavailable or throwing. */
export function getLocalStorage(): Pick<
  Storage,
  "getItem" | "removeItem" | "setItem"
> | null {
  try {
    return typeof globalThis.localStorage === "undefined"
      ? null
      : globalThis.localStorage;
  } catch {
    return null;
  }
}

/**
 * Loads a stored preference, funneling every failure mode (no storage,
 * storage throws, `parse` throws) into `parse(null)` so the parser's
 * null-branch is the single source of the fallback value.
 */
export function loadStoredPreference<T>(
  storageKey: string,
  parse: (stored: string | null) => T,
): T {
  const storage = getLocalStorage();
  if (!storage) {
    return parse(null);
  }
  try {
    return parse(storage.getItem(storageKey));
  } catch {
    return parse(null);
  }
}

export function saveStoredPreference(storageKey: string, value: string): void {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(storageKey, value);
  } catch {
    // Persistence is best-effort; ignore disabled storage / quota errors.
  }
}

/** Forgets a stored preference, so the next load reads its fallback. */
export function clearStoredPreference(storageKey: string): void {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(storageKey);
  } catch {
    // Best-effort, as saving is.
  }
}

export interface StoredOptInPreference {
  readonly enabled: () => boolean;
  readonly refresh: () => void;
  readonly setEnabled: (enabled: boolean) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Creates a device-local opt-in boolean preference persisted as
 * `"enabled" | "disabled"` (defaulting to `false`) that stays in sync across
 * tabs via `storage` events and supports explicit `refresh()` after a reset.
 */
export function createStoredOptInPreference(
  storageKey: string,
): StoredOptInPreference {
  const listeners = new Set<() => void>();
  const load = () =>
    loadStoredPreference(storageKey, (stored) => stored === "enabled");
  let current = load();
  const update = (next: boolean) => {
    if (next === current) return;
    current = next;
    for (const listener of [...listeners]) listener();
  };
  const refresh = () => update(load());
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey) {
      refresh();
    }
  };
  const listening = typeof window !== "undefined";
  return {
    enabled: () => current,
    refresh,
    setEnabled(enabled) {
      saveStoredPreference(storageKey, enabled ? "enabled" : "disabled");
      update(enabled);
    },
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1 && listening) {
        window.addEventListener("storage", onStorage);
        refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && listening) {
          window.removeEventListener("storage", onStorage);
        }
      };
    },
  };
}
