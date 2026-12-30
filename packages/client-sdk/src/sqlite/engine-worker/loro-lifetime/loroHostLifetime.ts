/**
 * Host positive visibility marker tracker enabling
 * `LoroWindowPolicy::CountVisibleDeaths` (`VoidUpdateProgress.tla`, `#3194`).
 *
 * Markers are written only once sync initializes and only while visible, and
 * removed on hide, `pagehide`, or clean exit. Because marker absence always
 * means "do not count", quota or storage errors fail closed rather than
 * charging a hidden death against an honest update.
 */

import type { EngineWasmSyncLoroLifetimeConfig } from "@tearleads/core/engine-wasm";
import {
  type LoroHostLifetimeEffect,
  type LoroHostLifetimeEvent,
  type LoroHostLifetimeState,
  transitionLoroHostLifetime,
} from "./loroHostLifetimeMachine";
import {
  clearLoroLifetimeMarkers,
  collectScopedVisibleMarkers,
  createPageLoroVisibility,
  defaultBrowserMarkerStorage,
  defaultBrowserVisibility,
  isNativeLockPoisonedError,
  type LoroHostMarkerStorage,
  type LoroHostVisibility,
  type LoroHostVisibilityPage,
  loroMarkerScopeTag,
  markerKey,
  probeMarkers,
  quietly,
  VISIBLE_MARKER_PREFIX,
  writeVisibleVerified,
} from "./loroHostLifetimeStorage";

export {
  clearLoroLifetimeMarkers,
  createPageLoroVisibility,
  isNativeLockPoisonedError,
  type LoroHostMarkerStorage,
  type LoroHostVisibility,
  type LoroHostVisibilityPage,
  loroMarkerScopeTag,
};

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
   * Prunes foreign visibility markers sent in `config.confirmedVisibleLifetimes`
   * except those returned in `retainedVisibleLifetimes` (which still have
   * unclaimed rows in `document_loro_windows`). Pass `undefined` when `SyncInit`
   * was bypassed (active sync reused) so no markers are pruned prematurely.
   */
  readonly ackReconciled: (
    retainedVisibleLifetimes: ReadonlyArray<string> | undefined,
  ) => void;
}

export interface LoroHostLifetimeTracker {
  /** Current closed state of this host lifetime tracker. */
  getState(): LoroHostLifetimeState;
  /**
   * Writes the own positive visibility marker (when visible) and collects any
   * foreign positive visibility markers for this database scope.
   */
  prepareSyncInit(): PreparedSyncInitLoroLifetime;
  /**
   * Marks this lifetime as exiting cleanly (removes own visibility marker
   * synchronously and detaches listeners so clean teardown never counts).
   */
  markCleanExit(): void;
  /**
   * Detaches listeners after an unexpected worker/native trap or crash WITHOUT
   * removing the visibility marker, so a subsequent crash-recovery reload never
   * erases a visible crash.
   */
  markCrashed(): void;
  /** Removes every visibility marker stored for this database scope. */
  clearScope(): void;
}

/** Injectable browser/test overrides for host Loro lifetime marker tracking. */
export interface LoroHostLifetimeEnvOptions {
  readonly storage?: LoroHostMarkerStorage | null | undefined;
  readonly visibility?: LoroHostVisibility | null | undefined;
}

/** Host positive visibility marker configuration for a remote native transport. */
export interface RemoteEngineLoroLifetimeOptions
  extends LoroHostLifetimeEnvOptions {
  readonly dbName: string;
  readonly persistence?: string | undefined;
  /** Receives a crash-detach callback to invoke when the native host dies unexpectedly. */
  readonly registerCrashDetach?: ((detach: () => void) => void) | undefined;
}

function extractRetainedVisibleLifetimes(
  result: unknown,
): ReadonlyArray<string> | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  if (Reflect.get(result, "kind") !== "syncStatus") return undefined;
  const status = Reflect.get(result, "status");
  if (typeof status !== "object" || status === null) return undefined;
  const retained = Reflect.get(status, "retainedLoroVisibleLifetimes");
  if (
    Array.isArray(retained) &&
    retained.every((entry) => typeof entry === "string")
  ) {
    return retained;
  }
  return undefined;
}

/**
 * Enriches a `syncStart` command with host Loro lifetime markers when the
 * caller has not already specified `config.loroLifetime`, and prunes settled
 * foreign markers only after `SyncInit` resolves.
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
  prepared.ackReconciled(extractRetainedVisibleLifetimes(result));
  return result;
}

/** Manages replaceable worker-epoch Loro lifetime trackers for a leader coordinator. */
export interface LoroLifetimeEpochController {
  startEpoch(): void;
  markCleanExit(): void;
  markCrashed(): void;
  clearScope(): void;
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
    clearScope() {
      if (options.persistence === "memory") return;
      if (active) active.clearScope();
      else clearLoroLifetimeMarkers(options.dbName, options.storage);
    },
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

function createIsolateOnlyTracker(
  dbName: string,
  allowClearScope: boolean,
  storageOverride?: LoroHostMarkerStorage | null,
): LoroHostLifetimeTracker {
  const state: LoroHostLifetimeState = { status: "isolateOnly" };
  return {
    clearScope: () => {
      if (allowClearScope) clearLoroLifetimeMarkers(dbName, storageOverride);
    },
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
  const foreign = collectScopedVisibleMarkers(storage, scopeTag, lifetimeId);
  return {
    ackReconciled(retainedVisibleLifetimes) {
      if (retainedVisibleLifetimes === undefined) return;
      const retainedSet = new Set(retainedVisibleLifetimes);
      for (const [id, key] of foreign.keysById) {
        if (!retainedSet.has(id)) {
          quietly(() => storage.removeItem(key), undefined);
        }
      }
    },
    config: {
      ...(foreign.ids.length > 0
        ? { confirmedVisibleLifetimes: foreign.ids }
        : {}),
      lifetimeId,
      policy: "countVisibleDeaths",
    },
  };
}

function createActiveLoroHostLifetimeTracker(
  storage: LoroHostMarkerStorage,
  visibility: LoroHostVisibility,
  dbName: string,
  scopeTag: string,
  lifetimeId: string,
): LoroHostLifetimeTracker {
  const clearVisible = (id: string) =>
    quietly(
      () => storage.removeItem(markerKey(VISIBLE_MARKER_PREFIX, scopeTag, id)),
      undefined,
    );
  let detachListeners: (() => void) | null = null;
  let state: LoroHostLifetimeState = {
    hidden: quietly(() => visibility.hidden(), true),
    lifetimeId,
    status: "active",
    synced: false,
  };
  const runEffect = (effect: LoroHostLifetimeEffect): boolean => {
    if (effect.type === "SET_VISIBLE_MARKER") {
      return writeVisibleVerified(storage, scopeTag, effect.lifetimeId);
    }
    if (effect.type === "CLEAR_VISIBLE_MARKER") {
      clearVisible(effect.lifetimeId);
      return true;
    }
    const detach = detachListeners;
    detachListeners = null;
    detach?.();
    return true;
  };
  const dispatch = (event: LoroHostLifetimeEvent): boolean => {
    const next = transitionLoroHostLifetime(state, event);
    state = next.state;
    let allOk = true;
    for (const effect of next.effects) {
      if (!runEffect(effect)) allOk = false;
    }
    return allOk;
  };
  detachListeners = visibility.subscribe(() => {
    dispatch({
      hidden: quietly(() => visibility.hidden(), true),
      type: "VISIBILITY_CHANGED",
    });
  });
  return {
    clearScope: () => clearLoroLifetimeMarkers(dbName, storage),
    getState: () => state,
    markCleanExit: () => {
      dispatch({ type: "CLEAN_EXIT" });
    },
    markCrashed: () => {
      dispatch({ type: "CRASHED" });
    },
    prepareSyncInit() {
      if (state.status !== "active") {
        return { ackReconciled: () => undefined, config: undefined };
      }
      dispatch({
        hidden: quietly(() => visibility.hidden(), true),
        type: "VISIBILITY_CHANGED",
      });
      if (state.status !== "active") {
        return { ackReconciled: () => undefined, config: undefined };
      }
      const markerOk = state.hidden
        ? probeMarkers(storage, scopeTag, lifetimeId) &&
          dispatch({ type: "SYNC_PREPARED" })
        : dispatch({ type: "SYNC_PREPARED" });
      if (!markerOk) {
        dispatch({ type: "STORAGE_WRITE_FAILED" });
        return { ackReconciled: () => undefined, config: undefined };
      }
      return buildPreparedSyncInit(storage, scopeTag, lifetimeId);
    },
  };
}

/**
 * Creates a host positive visibility marker tracker for one persistent
 * database lifetime. Fails closed to `isolateOnly` when `persistence === "memory"`
 * or when synchronous storage or page visibility is unavailable. Writes zero
 * `localStorage` keys until `prepareSyncInit()` runs.
 */
export function createLoroHostLifetimeTracker(
  options: CreateLoroHostLifetimeTrackerOptions,
): LoroHostLifetimeTracker {
  if (options.persistence === "memory" || options.dbName.length === 0) {
    return createIsolateOnlyTracker(options.dbName, false, options.storage);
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
    return createIsolateOnlyTracker(options.dbName, true, storage);
  }
  return createActiveLoroHostLifetimeTracker(
    storage,
    visibility,
    options.dbName,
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
