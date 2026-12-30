/**
 * Host clean-exit and hidden-exit marker tracker enabling
 * `LoroWindowPolicy::CountVisibleDeaths` (`VoidUpdateProgress.tla`, `#3194`).
 *
 * Each persistent database scope hashes its `dbName` into a synchronous
 * `localStorage` namespace so multiple accounts/databases on one origin never
 * interfere. When working synchronous storage and page visibility (`pagehide`
 * / `visibilitychange`) are both available, the tracker enables
 * `countVisibleDeaths` with a stable `lifetimeId`; otherwise it fails closed
 * to `isolateOnly` without writing any markers.
 */

import type { EngineWasmSyncLoroLifetimeConfig } from "@tearleads/core/engine-wasm";
import {
  type LoroHostLifetimeEffect,
  type LoroHostLifetimeEvent,
  type LoroHostLifetimeState,
  transitionLoroHostLifetime,
} from "./loroHostLifetimeMachine";

const HIDDEN_MARKER_PREFIX = "tearleads-loro-hidden:";
const FAILED_MARKER_PREFIX = "tearleads-loro-failed:";
const PROBE_MARKER_PREFIX = "tearleads-loro-probe:";

/** Synchronous key-value storage used for clean-exit / hidden markers (`localStorage`). */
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

export interface CreateLoroHostLifetimeTrackerOptions {
  /** Database name used to namespace markers per persistent database. */
  readonly dbName: string;
  /** Database persistence mode; `"memory"` always stays on `isolateOnly`. */
  readonly persistence?: string | undefined;
  /** Optional explicit lifetime ID (defaults to `crypto.randomUUID()`). */
  readonly lifetimeId?: string | undefined;
  /** Optional marker storage override (defaults to `globalThis.localStorage`). */
  readonly storage?: LoroHostMarkerStorage | null | undefined;
  /** Optional visibility override (defaults to `document` + `pagehide`/`pageshow`). */
  readonly visibility?: LoroHostVisibility | null | undefined;
}

export interface PreparedSyncInitLoroLifetime {
  /**
   * Payload attached to `SyncInitRequest.loroLifetime`, or `undefined` when
   * this host runs under the fail-closed `isolateOnly` default without markers.
   */
  readonly config: EngineWasmSyncLoroLifetimeConfig | undefined;
  /**
   * Prunes only the ended-lifetime markers reconciled by this `SyncInit` call.
   * Call only after `SyncInit` succeeds against SQLite.
   */
  readonly ackReconciled: () => void;
}

export interface LoroHostLifetimeTracker {
  /** Current closed state of this host lifetime tracker. */
  getState(): LoroHostLifetimeState;
  /**
   * Builds the `SyncInit` Loro lifetime config, collecting any foreign ended
   * hidden/failed markers for this database scope.
   */
  prepareSyncInit(): PreparedSyncInitLoroLifetime;
  /**
   * Marks this lifetime as exiting cleanly (writes the hidden marker
   * synchronously and detaches listeners so clean teardown never counts).
   */
  markCleanExit(): void;
  /**
   * Detaches listeners after an unexpected worker/native crash WITHOUT writing
   * a hidden marker, so a subsequent crash-recovery reload never masks a
   * visible death.
   */
  markCrashed(): void;
}

/** Injectable browser/test overrides for host Loro lifetime marker tracking. */
export interface LoroHostLifetimeEnvOptions {
  readonly storage?: LoroHostMarkerStorage | null | undefined;
  readonly visibility?: LoroHostVisibility | null | undefined;
}

/** Host clean-exit / hidden-exit marker configuration for a remote native transport. */
export interface RemoteEngineLoroLifetimeOptions
  extends LoroHostLifetimeEnvOptions {
  readonly dbName: string;
  readonly persistence?: string | undefined;
  /** Receives a crash-detach callback to invoke when the native host dies unexpectedly. */
  readonly registerCrashDetach?: ((detach: () => void) => void) | undefined;
}

/**
 * Enriches a `syncStart` command with host Loro lifetime markers when the
 * caller has not already specified `config.loroLifetime`, and prunes the
 * reconciled foreign markers only after `run` resolves.
 */
export async function runWithLoroLifetime<
  TCommand extends { readonly method: string },
  TResult,
>(
  tracker: LoroHostLifetimeTracker | null,
  command: TCommand,
  run: (enriched: TCommand) => Promise<TResult>,
): Promise<TResult> {
  if (!tracker || command.method !== "syncStart") {
    return run(command);
  }
  const config = Reflect.get(command, "config");
  if (
    typeof config !== "object" ||
    config === null ||
    Reflect.get(config, "loroLifetime") !== undefined
  ) {
    return run(command);
  }
  const prepared = tracker.prepareSyncInit();
  if (prepared.config === undefined) {
    return run(command);
  }
  const enriched = {
    ...command,
    config: { ...config, loroLifetime: prepared.config },
  } as TCommand;
  const result = await run(enriched);
  prepared.ackReconciled();
  return result;
}

/** Manages replaceable worker-epoch Loro lifetime trackers for a leader coordinator. */
export interface LoroLifetimeEpochController {
  startEpoch(): void;
  markCleanExit(): void;
  markCrashed(): void;
  runCommand<TCommand extends { readonly method: string }, TResult>(
    command: TCommand,
    run: (enriched: TCommand) => Promise<TResult>,
  ): Promise<TResult>;
}

export function createLoroLifetimeEpochController(
  options: CreateLoroHostLifetimeTrackerOptions,
): LoroLifetimeEpochController {
  let active: LoroHostLifetimeTracker | null = null;
  return {
    markCleanExit() {
      const current = active;
      active = null;
      current?.markCleanExit();
    },
    markCrashed() {
      const current = active;
      active = null;
      current?.markCrashed();
    },
    runCommand(command, run) {
      return runWithLoroLifetime(active, command, run);
    },
    startEpoch() {
      active?.markCleanExit();
      active = createLoroHostLifetimeTracker(options);
    },
  };
}

function quietly<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Deterministic 64-bit FNV-1a hex tag (synchronous, zero `:` characters). */
export function loroMarkerScopeTag(dbName: string): string {
  let hi = 0x811c9dc5;
  let lo = 0xcbf29ce4;
  for (let i = 0; i < dbName.length; i += 1) {
    const code = dbName.charCodeAt(i);
    hi = Math.imul(hi ^ code, 0x01000193) >>> 0;
    lo = Math.imul(lo ^ (code + i + 1), 0x01000193) >>> 0;
  }
  return `${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
}

function markerKey(prefix: string, scopeTag: string, id: string): string {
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

function defaultBrowserMarkerStorage(): LoroHostMarkerStorage | null {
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

function defaultBrowserVisibility(): LoroHostVisibility | null {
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

function probeMarkers(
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

function collectForeignMarkers(
  storage: LoroHostMarkerStorage,
  prefix: string,
  scopeTag: string,
  ownLifetimeId: string,
): {
  readonly ids: ReadonlyArray<string>;
  readonly keys: ReadonlyArray<string>;
} {
  const fullPrefix = `${prefix}${scopeTag}:`;
  const ids: string[] = [];
  const keys: string[] = [];
  quietly(() => {
    const count = storage.length;
    for (let i = 0; i < count; i += 1) {
      const k = storage.key(i);
      if (!k?.startsWith(fullPrefix)) continue;
      const id = k.slice(fullPrefix.length);
      if (id.length === 0 || id === ownLifetimeId) continue;
      if (storage.getItem(k) !== null) {
        ids.push(id);
        keys.push(k);
      }
    }
  }, undefined);
  return { ids, keys };
}

function createIsolateOnlyTracker(): LoroHostLifetimeTracker {
  const state: LoroHostLifetimeState = { status: "isolateOnly" };
  return {
    getState: () => state,
    markCleanExit: () => undefined,
    markCrashed: () => undefined,
    prepareSyncInit: () => ({
      ackReconciled: () => undefined,
      config: undefined,
    }),
  };
}

function buildPreparedSyncInit(
  storage: LoroHostMarkerStorage,
  scopeTag: string,
  lifetimeId: string,
): PreparedSyncInitLoroLifetime {
  const hidden = collectForeignMarkers(
    storage,
    HIDDEN_MARKER_PREFIX,
    scopeTag,
    lifetimeId,
  );
  const failed = collectForeignMarkers(
    storage,
    FAILED_MARKER_PREFIX,
    scopeTag,
    lifetimeId,
  );
  const keysToPrune = [...hidden.keys, ...failed.keys];
  return {
    ackReconciled() {
      for (const k of keysToPrune) {
        quietly(() => storage.removeItem(k), undefined);
      }
    },
    config: {
      ...(failed.ids.length > 0 ? { endedFailedLifetimes: failed.ids } : {}),
      ...(hidden.ids.length > 0 ? { endedHiddenLifetimes: hidden.ids } : {}),
      lifetimeId,
      policy: "countVisibleDeaths",
    },
  };
}

function createActiveLoroHostLifetimeTracker(
  storage: LoroHostMarkerStorage,
  visibility: LoroHostVisibility,
  scopeTag: string,
  lifetimeId: string,
): LoroHostLifetimeTracker {
  const writeHidden = (id: string) =>
    quietly(
      () => storage.setItem(markerKey(HIDDEN_MARKER_PREFIX, scopeTag, id), "1"),
      undefined,
    );
  const clearHidden = (id: string) =>
    quietly(
      () => storage.removeItem(markerKey(HIDDEN_MARKER_PREFIX, scopeTag, id)),
      undefined,
    );
  let detachListeners: (() => void) | null = null;
  const initialHidden = quietly(() => visibility.hidden(), true);
  let state: LoroHostLifetimeState = {
    hidden: initialHidden,
    lifetimeId,
    status: "active",
  };
  if (initialHidden) writeHidden(lifetimeId);

  const runEffect = (effect: LoroHostLifetimeEffect) => {
    if (effect.type === "SET_HIDDEN_MARKER") writeHidden(effect.lifetimeId);
    else if (effect.type === "CLEAR_HIDDEN_MARKER")
      clearHidden(effect.lifetimeId);
    else {
      const detach = detachListeners;
      detachListeners = null;
      detach?.();
    }
  };
  const dispatch = (event: LoroHostLifetimeEvent) => {
    const next = transitionLoroHostLifetime(state, event);
    state = next.state;
    for (const effect of next.effects) runEffect(effect);
  };
  detachListeners = visibility.subscribe(() => {
    dispatch({
      hidden: quietly(() => visibility.hidden(), true),
      type: "VISIBILITY_CHANGED",
    });
  });
  return {
    getState: () => state,
    markCleanExit: () => dispatch({ type: "CLEAN_EXIT" }),
    markCrashed: () => dispatch({ type: "CRASHED" }),
    prepareSyncInit: () => buildPreparedSyncInit(storage, scopeTag, lifetimeId),
  };
}

/**
 * Creates a host clean-exit / hidden-exit marker tracker for one persistent
 * database lifetime. Fails closed to `isolateOnly` when `persistence === "memory"`
 * or when synchronous storage or page visibility is unavailable.
 */
export function createLoroHostLifetimeTracker(
  options: CreateLoroHostLifetimeTrackerOptions,
): LoroHostLifetimeTracker {
  if (options.persistence === "memory" || options.dbName.length === 0) {
    return createIsolateOnlyTracker();
  }
  const scopeTag = loroMarkerScopeTag(options.dbName);
  const lifetimeId =
    options.lifetimeId && options.lifetimeId.length > 0
      ? options.lifetimeId
      : crypto.randomUUID();
  const storage =
    options.storage !== undefined
      ? options.storage
      : defaultBrowserMarkerStorage();
  const visibility =
    options.visibility !== undefined
      ? options.visibility
      : defaultBrowserVisibility();
  if (!storage || !visibility || !probeMarkers(storage, scopeTag, lifetimeId)) {
    return createIsolateOnlyTracker();
  }
  return createActiveLoroHostLifetimeTracker(
    storage,
    visibility,
    scopeTag,
    lifetimeId,
  );
}

/** Creates a tracker for a remote native transport and wires optional crash detachment. */
export function createRemoteLoroHostLifetimeTracker(
  options: RemoteEngineLoroLifetimeOptions | undefined,
): LoroHostLifetimeTracker | null {
  if (!options) return null;
  const tracker = createLoroHostLifetimeTracker(options);
  options.registerCrashDetach?.(() => tracker.markCrashed());
  return tracker;
}
