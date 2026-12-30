/**
 * Synchronous browser/WebView storage, 64-bit FNV-1a scope tagging, page
 * visibility adapter, and poisoned-lock error detection for host Loro
 * positive visibility markers (`VoidUpdateProgress.tla`, `#3194`).
 */

export const VISIBLE_MARKER_PREFIX = "tearleads-loro-visible:";
const PROBE_MARKER_PREFIX = "tearleads-loro-probe:";
const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;
const UTF8_ENCODER = new TextEncoder();

/** Synchronous key-value storage used for positive visibility markers (`localStorage`). */
export interface LoroHostMarkerStorage {
  readonly length: number;
  getItem(key: string): string | null;
  key(index: number): string | null;
  removeItem(key: string): void;
  setItem(key: string, value: string): void;
}

/** Page / WebView visibility surface used to classify `HiddenKill` exits. */
export interface LoroHostVisibility {
  hidden(): boolean;
  subscribe(listener: () => void): () => void;
}

/** Minimal DOM-like page surface adapted into {@link LoroHostVisibility}. */
export interface LoroHostVisibilityPage {
  addEventListener(type: "pagehide" | "pageshow", listener: () => void): void;
  removeEventListener(
    type: "pagehide" | "pageshow",
    listener: () => void,
  ): void;
  readonly document: {
    addEventListener(type: "visibilitychange", listener: () => void): void;
    removeEventListener(type: "visibilitychange", listener: () => void): void;
    readonly visibilityState: string;
  };
}

export function quietly<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

const NATIVE_ENGINE_POISONED_LOCK_RE =
  /(?:native engine (?:instance|sqlite|blob|registry)|handle sync state) lock poisoned/i;

/** Detects a fatal poisoned native Rust engine mutex error returned from unwinding builds. */
export function isNativeLockPoisonedError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return NATIVE_ENGINE_POISONED_LOCK_RE.test(message);
}

/** Deterministic 64-bit FNV-1a lowercase hex tag over UTF-8 bytes (zero `:` characters). */
export function loroMarkerScopeTag(dbName: string): string {
  let hash = FNV1A_64_OFFSET;
  for (const byte of UTF8_ENCODER.encode(dbName)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

export function markerKey(
  prefix: string,
  scopeTag: string,
  id: string,
): string {
  return `${prefix}${scopeTag}:${id}`;
}

/** Adapts browser/WebView `visibilitychange`, `pagehide`, and `pageshow` events. */
export function createPageLoroVisibility(
  page: LoroHostVisibilityPage,
): LoroHostVisibility {
  let pageHidden = false;
  return {
    hidden: () => pageHidden || page.document.visibilityState === "hidden",
    subscribe(listener) {
      const onVisibilityChange = () => {
        listener();
      };
      const onPageHide = () => {
        pageHidden = true;
        listener();
      };
      const onPageShow = () => {
        pageHidden = false;
        listener();
      };
      page.document.addEventListener("visibilitychange", onVisibilityChange);
      page.addEventListener("pagehide", onPageHide);
      page.addEventListener("pageshow", onPageShow);
      return () => {
        page.document.removeEventListener(
          "visibilitychange",
          onVisibilityChange,
        );
        page.removeEventListener("pagehide", onPageHide);
        page.removeEventListener("pageshow", onPageShow);
      };
    },
  };
}

export function defaultBrowserMarkerStorage(): LoroHostMarkerStorage | null {
  return quietly(() => {
    const storage = globalThis.localStorage;
    if (
      typeof storage !== "object" ||
      storage === null ||
      typeof storage.getItem !== "function" ||
      typeof storage.setItem !== "function" ||
      typeof storage.removeItem !== "function" ||
      typeof storage.key !== "function"
    ) {
      return null;
    }
    return storage;
  }, null);
}

export function defaultBrowserVisibility(): LoroHostVisibility | null {
  return quietly(() => {
    const doc = globalThis.document;
    if (
      typeof doc !== "object" ||
      doc === null ||
      typeof doc.visibilityState !== "string" ||
      typeof doc.addEventListener !== "function" ||
      typeof doc.removeEventListener !== "function" ||
      typeof globalThis.addEventListener !== "function" ||
      typeof globalThis.removeEventListener !== "function"
    ) {
      return null;
    }
    return createPageLoroVisibility({
      addEventListener: (type, listener) =>
        globalThis.addEventListener(type, listener),
      document: doc,
      removeEventListener: (type, listener) =>
        globalThis.removeEventListener(type, listener),
    });
  }, null);
}

export function probeMarkers(
  storage: LoroHostMarkerStorage,
  scopeTag: string,
  lifetimeId: string,
): boolean {
  const key = markerKey(PROBE_MARKER_PREFIX, scopeTag, lifetimeId);
  return quietly(() => {
    storage.setItem(key, "1");
    const ok = storage.getItem(key) === "1";
    storage.removeItem(key);
    return ok;
  }, false);
}

export function writeVisibleVerified(
  storage: LoroHostMarkerStorage,
  scopeTag: string,
  lifetimeId: string,
): boolean {
  const key = markerKey(VISIBLE_MARKER_PREFIX, scopeTag, lifetimeId);
  return quietly(() => {
    storage.setItem(key, "1");
    return storage.getItem(key) === "1";
  }, false);
}

export function collectScopedVisibleMarkers(
  storage: LoroHostMarkerStorage,
  scopeTag: string,
  excludeLifetimeId: string | null,
): {
  readonly ids: ReadonlyArray<string>;
  readonly keysById: ReadonlyMap<string, string>;
} {
  const fullPrefix = `${VISIBLE_MARKER_PREFIX}${scopeTag}:`;
  const ids: string[] = [];
  const keysById = new Map<string, string>();
  quietly(() => {
    const count = storage.length;
    for (let i = 0; i < count; i += 1) {
      const k = storage.key(i);
      if (!k?.startsWith(fullPrefix)) continue;
      const id = k.slice(fullPrefix.length);
      if (id.length === 0 || id === excludeLifetimeId) continue;
      if (storage.getItem(k) !== null) {
        ids.push(id);
        keysById.set(id, k);
      }
    }
  }, undefined);
  return { ids, keysById };
}

/** Removes all Loro positive visibility markers stored for `dbName` (called on DB delete). */
export function clearLoroLifetimeMarkers(
  dbName: string,
  storageOverride?: LoroHostMarkerStorage | null,
): void {
  if (dbName.length === 0) return;
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : defaultBrowserMarkerStorage();
  if (!storage) return;
  const { keysById } = collectScopedVisibleMarkers(
    storage,
    loroMarkerScopeTag(dbName),
    null,
  );
  for (const key of keysById.values()) {
    quietly(() => storage.removeItem(key), undefined);
  }
}
