import { describe, expect, test } from "bun:test";
import {
  createLoroHostLifetimeTracker,
  createPageLoroVisibility,
  type LoroHostMarkerStorage,
  type LoroHostVisibility,
  loroMarkerScopeTag,
} from "./loroHostLifetime";
import { transitionLoroHostLifetime } from "./loroHostLifetimeMachine";

function createMemoryStorage(
  initial: Record<string, string> = {},
): LoroHostMarkerStorage & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>(Object.entries(initial));
  return {
    entries,
    get length() {
      return entries.size;
    },
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => Array.from(entries.keys())[index] ?? null,
    removeItem(key) {
      entries.delete(key);
    },
    setItem(key, value) {
      entries.set(key, value);
    },
  };
}

function createFakePage(initialVisibility: "visible" | "hidden" = "visible") {
  let visibilityState: string = initialVisibility;
  const pageListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const add = (
    map: Map<string, Set<() => void>>,
    type: string,
    fn: () => void,
  ) => {
    const set = map.get(type) ?? new Set<() => void>();
    set.add(fn);
    map.set(type, set);
  };
  const remove = (
    map: Map<string, Set<() => void>>,
    type: string,
    fn: () => void,
  ) => {
    map.get(type)?.delete(fn);
  };
  const emit = (map: Map<string, Set<() => void>>, type: string) => {
    for (const fn of [...(map.get(type) ?? [])]) {
      fn();
    }
  };
  return {
    emitPageHide: () => emit(pageListeners, "pagehide"),
    emitPageShow: () => emit(pageListeners, "pageshow"),
    listenerCount: () =>
      (pageListeners.get("pagehide")?.size ?? 0) +
      (pageListeners.get("pageshow")?.size ?? 0) +
      (docListeners.get("visibilitychange")?.size ?? 0),
    page: {
      addEventListener: (type: "pagehide" | "pageshow", fn: () => void) =>
        add(pageListeners, type, fn),
      document: {
        addEventListener: (type: "visibilitychange", fn: () => void) =>
          add(docListeners, type, fn),
        removeEventListener: (type: "visibilitychange", fn: () => void) =>
          remove(docListeners, type, fn),
        get visibilityState() {
          return visibilityState;
        },
      },
      removeEventListener: (type: "pagehide" | "pageshow", fn: () => void) =>
        remove(pageListeners, type, fn),
    },
    setVisibility(next: "visible" | "hidden") {
      visibilityState = next;
      emit(docListeners, "visibilitychange");
    },
  };
}

describe("transitionLoroHostLifetime", () => {
  test("clean exit latches hidden marker and detaches listeners; crashed detaches without marking hidden", () => {
    const active = {
      hidden: false,
      lifetimeId: "life-1",
      status: "active" as const,
    };
    const clean = transitionLoroHostLifetime(active, { type: "CLEAN_EXIT" });
    expect(clean.state).toEqual({ lifetimeId: "life-1", status: "cleanExit" });
    expect(clean.effects).toEqual([
      { type: "DETACH_LISTENERS" },
      { lifetimeId: "life-1", type: "SET_HIDDEN_MARKER" },
    ]);
    // Further events after terminal states are ignored.
    expect(
      transitionLoroHostLifetime(clean.state, {
        hidden: false,
        type: "VISIBILITY_CHANGED",
      }).effects,
    ).toEqual([]);

    const crashed = transitionLoroHostLifetime(active, { type: "CRASHED" });
    expect(crashed.state).toEqual({
      hiddenAtCrash: false,
      lifetimeId: "life-1",
      status: "crashed",
    });
    expect(crashed.effects).toEqual([{ type: "DETACH_LISTENERS" }]);
  });
});

describe("createLoroHostLifetimeTracker", () => {
  test("fails closed to isolateOnly for memory persistence or unavailable/throwing storage", () => {
    const storage = createMemoryStorage();
    const fakePage = createFakePage();
    const visibility = createPageLoroVisibility(fakePage.page);

    const mem = createLoroHostLifetimeTracker({
      dbName: "vault-a",
      persistence: "memory",
      storage,
      visibility,
    });
    expect(mem.getState()).toEqual({ status: "isolateOnly" });
    expect(mem.prepareSyncInit().config).toBeUndefined();
    expect(fakePage.listenerCount()).toBe(0);

    const throwingStorage: LoroHostMarkerStorage = {
      getItem: () => null,
      key: () => null,
      length: 0,
      removeItem: () => undefined,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const blocked = createLoroHostLifetimeTracker({
      dbName: "vault-a",
      persistence: "opfs",
      storage: throwingStorage,
      visibility,
    });
    expect(blocked.getState()).toEqual({ status: "isolateOnly" });
    expect(blocked.prepareSyncInit().config).toBeUndefined();

    const noVis = createLoroHostLifetimeTracker({
      dbName: "vault-a",
      persistence: "opfs",
      storage,
      visibility: null,
    });
    expect(noVis.getState()).toEqual({ status: "isolateOnly" });
    expect(noVis.prepareSyncInit().config).toBeUndefined();
  });

  test("tracks visibilitychange, pagehide, cleanExit, crash reload safety, and scoped marker reconciliation", () => {
    const storage = createMemoryStorage();
    const scopeA = loroMarkerScopeTag("vault-a");
    const scopeB = loroMarkerScopeTag("vault-b");
    // Pre-seed another DB's marker plus an ended failed marker in vault-a.
    storage.setItem(`tearleads-loro-hidden:${scopeB}:other-db-life`, "1");
    storage.setItem(`tearleads-loro-failed:${scopeA}:prior-failed`, "1");

    // Lifetime 1 hides, comes back visible, then exits cleanly -> hidden marker stays.
    const page1 = createFakePage("visible");
    const life1 = createLoroHostLifetimeTracker({
      dbName: "vault-a",
      lifetimeId: "life-1",
      persistence: "opfs",
      storage,
      visibility: createPageLoroVisibility(page1.page),
    });
    expect(
      storage.getItem(`tearleads-loro-hidden:${scopeA}:life-1`),
    ).toBeNull();
    page1.setVisibility("hidden");
    expect(storage.getItem(`tearleads-loro-hidden:${scopeA}:life-1`)).toBe("1");
    page1.setVisibility("visible");
    expect(
      storage.getItem(`tearleads-loro-hidden:${scopeA}:life-1`),
    ).toBeNull();
    life1.markCleanExit();
    expect(storage.getItem(`tearleads-loro-hidden:${scopeA}:life-1`)).toBe("1");
    expect(page1.listenerCount()).toBe(0);

    // Lifetime 2 starts while visible, collects life-1 (hidden) + prior-failed,
    // ignores vault-b's marker, and prunes only vault-a reconciled keys on ack.
    const page2 = createFakePage("visible");
    const life2 = createLoroHostLifetimeTracker({
      dbName: "vault-a",
      lifetimeId: "life-2",
      persistence: "opfs",
      storage,
      visibility: createPageLoroVisibility(page2.page),
    });
    const prepared2 = life2.prepareSyncInit();
    expect(prepared2.config).toEqual({
      endedFailedLifetimes: ["prior-failed"],
      endedHiddenLifetimes: ["life-1"],
      lifetimeId: "life-2",
      policy: "countVisibleDeaths",
    });
    // Before ack, markers remain intact in case SyncInit fails.
    expect(storage.getItem(`tearleads-loro-hidden:${scopeA}:life-1`)).toBe("1");
    prepared2.ackReconciled();
    expect(
      storage.getItem(`tearleads-loro-hidden:${scopeA}:life-1`),
    ).toBeNull();
    expect(
      storage.getItem(`tearleads-loro-failed:${scopeA}:prior-failed`),
    ).toBeNull();
    expect(
      storage.getItem(`tearleads-loro-hidden:${scopeB}:other-db-life`),
    ).toBe("1");

    // Lifetime 2 crashes visibly; even if a recovery reload fires pagehide afterwards,
    // life-2 MUST NOT get a hidden marker.
    life2.markCrashed();
    expect(page2.listenerCount()).toBe(0);
    page2.emitPageHide();
    expect(
      storage.getItem(`tearleads-loro-hidden:${scopeA}:life-2`),
    ).toBeNull();

    // Lifetime 3 starts hidden (writes its own marker immediately) and must never
    // report or prune its own lifetimeId as ended.
    const page3 = createFakePage("hidden");
    const vis3: LoroHostVisibility = createPageLoroVisibility(page3.page);
    const life3 = createLoroHostLifetimeTracker({
      dbName: "vault-a",
      lifetimeId: "life-3",
      persistence: "opfs",
      storage,
      visibility: vis3,
    });
    expect(storage.getItem(`tearleads-loro-hidden:${scopeA}:life-3`)).toBe("1");
    const prepared3 = life3.prepareSyncInit();
    expect(prepared3.config).toEqual({
      lifetimeId: "life-3",
      policy: "countVisibleDeaths",
    });
    prepared3.ackReconciled();
    expect(storage.getItem(`tearleads-loro-hidden:${scopeA}:life-3`)).toBe("1");
    // If life-3 crashes while hidden, its hidden marker stays set.
    life3.markCrashed();
    expect(storage.getItem(`tearleads-loro-hidden:${scopeA}:life-3`)).toBe("1");
  });

  test("pagehide marks hidden even when visibilityState never changed", () => {
    const storage = createMemoryStorage();
    const scope = loroMarkerScopeTag("vault-c");
    const fakePage = createFakePage("visible");
    const life = createLoroHostLifetimeTracker({
      dbName: "vault-c",
      lifetimeId: "life-hide",
      persistence: "persistent",
      storage,
      visibility: createPageLoroVisibility(fakePage.page),
    });
    fakePage.emitPageHide();
    expect(storage.getItem(`tearleads-loro-hidden:${scope}:life-hide`)).toBe(
      "1",
    );
    fakePage.emitPageShow();
    expect(
      storage.getItem(`tearleads-loro-hidden:${scope}:life-hide`),
    ).toBeNull();
    life.markCleanExit();
    expect(storage.getItem(`tearleads-loro-hidden:${scope}:life-hide`)).toBe(
      "1",
    );
  });
});
