import { describe, expect, test } from "bun:test";
import {
  clearLoroLifetimeMarkers,
  createLoroHostLifetimeTracker,
  createPageLoroVisibility,
  isNativeLockPoisonedError,
  type LoroHostMarkerStorage,
  type LoroHostVisibilityPage,
  loroMarkerScopeTag,
} from "./loroHostLifetime";
import {
  type LoroHostLifetimeState,
  transitionLoroHostLifetime,
} from "./loroHostLifetimeMachine";

function createMemoryStorage(options?: {
  readonly failSet?: () => boolean;
}): LoroHostMarkerStorage & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => Array.from(entries.keys())[index] ?? null,
    get length() {
      return entries.size;
    },
    removeItem(key) {
      entries.delete(key);
    },
    setItem(key, value) {
      if (options?.failSet?.()) {
        throw new Error("QuotaExceededError");
      }
      entries.set(key, value);
    },
  };
}

function createFakePage(initialVisibility: "visible" | "hidden" = "visible") {
  let visibilityState: string = initialVisibility;
  const pageListeners = new Map<"pagehide" | "pageshow", Set<() => void>>();
  const docListeners = new Set<() => void>();
  const page: LoroHostVisibilityPage = {
    addEventListener(type, fn) {
      const set = pageListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      pageListeners.set(type, set);
    },
    document: {
      addEventListener(_type, fn) {
        docListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        docListeners.delete(fn);
      },
      get visibilityState() {
        return visibilityState;
      },
    },
    removeEventListener(type, fn) {
      pageListeners.get(type)?.delete(fn);
    },
  };
  return {
    docListeners,
    emitPageHide() {
      for (const fn of [...(pageListeners.get("pagehide") ?? [])]) fn();
    },
    emitPageShow() {
      for (const fn of [...(pageListeners.get("pageshow") ?? [])]) fn();
    },
    page,
    pageListeners,
    setVisibility(next: "visible" | "hidden") {
      visibilityState = next;
      for (const fn of [...docListeners]) fn();
    },
  };
}

describe("transitionLoroHostLifetime", () => {
  test("writes positive marker only after SYNC_PREPARED, clears on hide/cleanExit, preserves on crashed", () => {
    const start: LoroHostLifetimeState = {
      hidden: false,
      lifetimeId: "life-1",
      status: "active",
      synced: false,
    };

    // Before sync, visibility changes update state without emitting storage effects.
    const preHide = transitionLoroHostLifetime(start, {
      hidden: true,
      type: "VISIBILITY_CHANGED",
    });
    expect(preHide.effects).toEqual([]);
    const preShow = transitionLoroHostLifetime(preHide.state, {
      hidden: false,
      type: "VISIBILITY_CHANGED",
    });
    expect(preShow.effects).toEqual([]);

    // SYNC_PREPARED while visible emits SET_VISIBLE_MARKER.
    const synced = transitionLoroHostLifetime(preShow.state, {
      type: "SYNC_PREPARED",
    });
    expect(synced.effects).toEqual([
      { lifetimeId: "life-1", type: "SET_VISIBLE_MARKER" },
    ]);

    const hidden = transitionLoroHostLifetime(synced.state, {
      hidden: true,
      type: "VISIBILITY_CHANGED",
    });
    expect(hidden.effects).toEqual([
      { lifetimeId: "life-1", type: "CLEAR_VISIBLE_MARKER" },
    ]);

    const visible = transitionLoroHostLifetime(hidden.state, {
      hidden: false,
      type: "VISIBILITY_CHANGED",
    });
    expect(visible.effects).toEqual([
      { lifetimeId: "life-1", type: "SET_VISIBLE_MARKER" },
    ]);

    const clean = transitionLoroHostLifetime(visible.state, {
      type: "CLEAN_EXIT",
    });
    expect(clean.state).toEqual({ lifetimeId: "life-1", status: "cleanExit" });
    expect(clean.effects).toEqual([
      { type: "DETACH_LISTENERS" },
      { lifetimeId: "life-1", type: "CLEAR_VISIBLE_MARKER" },
    ]);
    expect(
      transitionLoroHostLifetime(clean.state, { type: "CRASHED" }).effects,
    ).toEqual([]);

    // Crash detaches listeners without clearing the visible marker.
    const crashed = transitionLoroHostLifetime(synced.state, {
      type: "CRASHED",
    });
    expect(crashed.state).toEqual({
      lifetimeId: "life-1",
      status: "crashed",
    });
    expect(crashed.effects).toEqual([{ type: "DETACH_LISTENERS" }]);
    expect(
      transitionLoroHostLifetime(crashed.state, { type: "CLEAN_EXIT" }).effects,
    ).toEqual([]);

    // Storage write failure falls closed to isolateOnly.
    const failed = transitionLoroHostLifetime(synced.state, {
      type: "STORAGE_WRITE_FAILED",
    });
    expect(failed.state).toEqual({ status: "isolateOnly" });
    expect(failed.effects).toEqual([
      { type: "DETACH_LISTENERS" },
      { lifetimeId: "life-1", type: "CLEAR_VISIBLE_MARKER" },
    ]);
  });
});

describe("loroMarkerScopeTag and native poisoned-lock detector", () => {
  test("computes standard 64-bit FNV-1a hex tags and detects poisoned native lock errors", () => {
    expect(loroMarkerScopeTag("")).toBe("cbf29ce484222325");
    expect(loroMarkerScopeTag("foobar")).toBe("85944171f73967e8");
    expect(loroMarkerScopeTag("vault-a")).not.toBe(
      loroMarkerScopeTag("vault-b"),
    );
    expect(
      isNativeLockPoisonedError(
        new Error("Native engine instance lock poisoned."),
      ),
    ).toBe(true);
    expect(
      isNativeLockPoisonedError("native engine SQLite lock poisoned"),
    ).toBe(true);
    expect(isNativeLockPoisonedError("Handle sync state lock poisoned.")).toBe(
      true,
    );
    expect(
      isNativeLockPoisonedError(
        new Error("Encrypted blob chunk cache lock poisoned."),
      ),
    ).toBe(false);
    expect(isNativeLockPoisonedError("storage session lock poisoned")).toBe(
      false,
    );
    expect(isNativeLockPoisonedError(new Error("network timeout"))).toBe(false);
  });
});

describe("createLoroHostLifetimeTracker", () => {
  test("fails closed to isolateOnly for memory persistence or unavailable/throwing storage", () => {
    const storage = createMemoryStorage();
    const page = createFakePage();

    const memScope = loroMarkerScopeTag("vault-1");
    storage.setItem(`tearleads-loro-visible:${memScope}:persisted-life`, "1");
    const mem = createLoroHostLifetimeTracker({
      dbName: "vault-1",
      persistence: "memory",
      storage,
      visibility: createPageLoroVisibility(page.page),
    });
    expect(mem.getState()).toEqual({ status: "isolateOnly" });
    expect(mem.prepareSyncInit().config).toBeUndefined();
    mem.clearScope();
    expect(
      storage.getItem(`tearleads-loro-visible:${memScope}:persisted-life`),
    ).toBe("1");
    storage.removeItem(`tearleads-loro-visible:${memScope}:persisted-life`);

    const throwingStorage = createMemoryStorage({ failSet: () => true });
    const broken = createLoroHostLifetimeTracker({
      dbName: "vault-1",
      persistence: "opfs-sahpool",
      storage: throwingStorage,
      visibility: createPageLoroVisibility(page.page),
    });
    expect(broken.getState()).toEqual({ status: "isolateOnly" });
    expect(broken.prepareSyncInit().config).toBeUndefined();
    expect(storage.entries.size).toBe(0);
  });

  test("writes zero markers before syncStart and fails closed on late quota errors", () => {
    let failWrites = false;
    const storage = createMemoryStorage({ failSet: () => failWrites });
    const page = createFakePage("visible");
    const scope = loroMarkerScopeTag("vault-quota");
    const keyOf = (id: string) => `tearleads-loro-visible:${scope}:${id}`;

    const unsynced = createLoroHostLifetimeTracker({
      dbName: "vault-quota",
      lifetimeId: "life-unsynced",
      persistence: "opfs-sahpool",
      storage,
      visibility: createPageLoroVisibility(page.page),
    });
    page.setVisibility("hidden");
    page.setVisibility("visible");
    unsynced.markCleanExit();
    expect(storage.entries.size).toBe(0);

    // Late quota failure on initial prepareSyncInit falls back to isolateOnly.
    const t1 = createLoroHostLifetimeTracker({
      dbName: "vault-quota",
      lifetimeId: "life-quota-init",
      persistence: "opfs-sahpool",
      storage,
      visibility: createPageLoroVisibility(page.page),
    });
    failWrites = true;
    const prep1 = t1.prepareSyncInit();
    expect(prep1.config).toBeUndefined();
    expect(t1.getState()).toEqual({ status: "isolateOnly" });
    expect(storage.entries.size).toBe(0);

    // Quota failure after hiding & returning visible leaves marker absent (fail closed!).
    failWrites = false;
    const t2 = createLoroHostLifetimeTracker({
      dbName: "vault-quota",
      lifetimeId: "life-quota-resume",
      persistence: "opfs-sahpool",
      storage,
      visibility: createPageLoroVisibility(page.page),
    });
    expect(t2.prepareSyncInit().config?.policy).toBe("countVisibleDeaths");
    expect(storage.getItem(keyOf("life-quota-resume"))).toBe("1");
    page.setVisibility("hidden");
    expect(storage.getItem(keyOf("life-quota-resume"))).toBeNull();
    failWrites = true;
    page.setVisibility("visible");
    expect(storage.getItem(keyOf("life-quota-resume"))).toBeNull();
    t2.markCleanExit();
  });

  test("tracks positive visibility, retained markers across restarts, crash reload safety, and scope cleanup", () => {
    const storage = createMemoryStorage();
    const page = createFakePage("visible");
    const scope = loroMarkerScopeTag("vault-main");
    const otherScope = loroMarkerScopeTag("vault-other");
    const keyOf = (id: string) => `tearleads-loro-visible:${scope}:${id}`;

    storage.setItem(keyOf("life-crash-with-row"), "1");
    storage.setItem(keyOf("life-crash-no-row"), "1");
    storage.setItem(`tearleads-loro-visible:${otherScope}:foreign-db`, "1");

    const tracker = createLoroHostLifetimeTracker({
      dbName: "vault-main",
      lifetimeId: "life-now",
      persistence: "opfs-sahpool",
      storage,
      visibility: createPageLoroVisibility(page.page),
    });
    expect(storage.getItem(keyOf("life-now"))).toBeNull();

    const prepared = tracker.prepareSyncInit();
    expect(storage.getItem(keyOf("life-now"))).toBe("1");
    expect(prepared.config).toEqual({
      confirmedVisibleLifetimes: ["life-crash-with-row", "life-crash-no-row"],
      lifetimeId: "life-now",
      policy: "countVisibleDeaths",
    });

    // Reused syncStart (undefined retained) must prune nothing.
    prepared.ackReconciled(undefined);
    expect(storage.getItem(keyOf("life-crash-no-row"))).toBe("1");

    // SyncInit returning retained=["life-crash-with-row"] prunes only life-crash-no-row.
    prepared.ackReconciled(["life-crash-with-row"]);
    expect(storage.getItem(keyOf("life-crash-with-row"))).toBe("1");
    expect(storage.getItem(keyOf("life-crash-no-row"))).toBeNull();
    expect(
      storage.getItem(`tearleads-loro-visible:${otherScope}:foreign-db`),
    ).toBe("1");

    // Hide removes own marker; pageshow/visible restores it; pagehide removes it.
    page.setVisibility("hidden");
    expect(storage.getItem(keyOf("life-now"))).toBeNull();
    page.setVisibility("visible");
    expect(storage.getItem(keyOf("life-now"))).toBe("1");
    page.emitPageHide();
    expect(storage.getItem(keyOf("life-now"))).toBeNull();
    page.emitPageShow();
    expect(storage.getItem(keyOf("life-now"))).toBe("1");

    // Crash detaches listeners so reload pagehide + close keep own positive marker intact!
    tracker.markCrashed();
    page.emitPageHide();
    tracker.markCleanExit();
    expect(storage.getItem(keyOf("life-now"))).toBe("1");
    expect(page.docListeners.size).toBe(0);

    // clearLoroLifetimeMarkers deletes only this database's scope keys.
    clearLoroLifetimeMarkers("vault-main", storage);
    expect(storage.getItem(keyOf("life-now"))).toBeNull();
    expect(storage.getItem(keyOf("life-crash-with-row"))).toBeNull();
    expect(
      storage.getItem(`tearleads-loro-visible:${otherScope}:foreign-db`),
    ).toBe("1");
  });

  test("page starting hidden writes no marker on prepareSyncInit, writes on visible, and fails closed on probe failure", () => {
    const storage = createMemoryStorage();
    const hiddenPage = createFakePage("hidden");
    const tracker = createLoroHostLifetimeTracker({
      dbName: "vault-hidden-start",
      persistence: "opfs-sahpool",
      storage,
      visibility: createPageLoroVisibility(hiddenPage.page),
    });
    const prepared = tracker.prepareSyncInit();
    expect(prepared.config?.policy).toBe("countVisibleDeaths");
    const lid = prepared.config?.lifetimeId ?? "";
    expect(lid.length).toBeGreaterThan(0);
    const scope = loroMarkerScopeTag("vault-hidden-start");
    const markerKey = `tearleads-loro-visible:${scope}:${lid}`;
    expect(storage.entries.has(markerKey)).toBe(false);
    hiddenPage.setVisibility("visible");
    expect(storage.entries.get(markerKey)).toBe("1");
    hiddenPage.setVisibility("hidden");
    expect(storage.entries.has(markerKey)).toBe(false);
    tracker.markCleanExit();

    const failingStorage = createMemoryStorage({ failSet: () => true });
    const hiddenFailPage = createFakePage("hidden");
    const failTracker = createLoroHostLifetimeTracker({
      dbName: "vault-hidden-probe-fail",
      persistence: "opfs-sahpool",
      storage: failingStorage,
      visibility: createPageLoroVisibility(hiddenFailPage.page),
    });
    expect(failTracker.prepareSyncInit().config).toBeUndefined();
    expect(failTracker.getState()).toEqual({ status: "isolateOnly" });
    hiddenFailPage.setVisibility("visible");
    expect(failingStorage.entries.size).toBe(0);
  });
});
