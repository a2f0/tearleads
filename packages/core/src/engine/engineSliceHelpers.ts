import {
  type EngineSliceId,
  type EngineSliceMethods,
  type EngineSliceParamsMap,
  type EngineSliceRevisionEntry,
  type EngineSliceSnapshot,
  type EngineSliceView,
  isEngineSliceId,
} from "./engineSliceTypes";

export type { DirtySliceSaveHints } from "./engineSliceDirty";
export { dirtyEngineSlicesForMethod } from "./engineSliceDirty";

/** Correlated `(slice, params)` input union for `getSliceSnapshot`. */
export type EngineGetSliceSnapshotInput<
  K extends EngineSliceId = EngineSliceId,
> = {
  readonly [S in K]: {
    readonly slice: S;
    readonly params?: EngineSliceParamsMap[S];
  };
}[K];

/**
 * Constructs a per-slice `Map` lookup table across all canonical
 * {@link EngineSliceId} entries without type assertions.
 */
export function createEngineSliceMapTable<
  ValueBySlice extends { readonly [K in EngineSliceId]: unknown },
>(): { readonly [K in EngineSliceId]: Map<string, ValueBySlice[K]> } {
  return {
    calendar: new Map(),
    contacts: new Map(),
    "document-history": new Map(),
    "document-session": new Map(),
    explorer: new Map(),
    favorites: new Map(),
    "org-manager": new Map(),
    runtime: new Map(),
    "sync-queues": new Map(),
    "system-monitor": new Map(),
  };
}

function freezeLoadingView<K extends EngineSliceId>(
  slice: K,
): EngineSliceView<K> {
  const view: EngineSliceView<K> = {
    error: null,
    revision: null,
    slice,
    state: null,
    status: "loading",
  };
  return Object.freeze(view);
}

const INITIAL_LOADING_VIEWS: {
  readonly [K in EngineSliceId]: EngineSliceView<K>;
} = {
  calendar: freezeLoadingView("calendar"),
  contacts: freezeLoadingView("contacts"),
  "document-history": freezeLoadingView("document-history"),
  "document-session": freezeLoadingView("document-session"),
  explorer: freezeLoadingView("explorer"),
  favorites: freezeLoadingView("favorites"),
  "org-manager": freezeLoadingView("org-manager"),
  runtime: freezeLoadingView("runtime"),
  "sync-queues": freezeLoadingView("sync-queues"),
  "system-monitor": freezeLoadingView("system-monitor"),
};

/** Returns the frozen initial `"loading"` view singleton for `slice`. */
export function initialLoadingEngineSliceView<K extends EngineSliceId>(
  slice: K,
): EngineSliceView<K> {
  return INITIAL_LOADING_VIEWS[slice];
}

function snapshotInput<K extends EngineSliceId>(
  slice: K,
  params: EngineSliceParamsMap[K] | undefined,
): EngineGetSliceSnapshotInput<K> {
  return params !== undefined ? { params, slice } : { slice };
}

// One entry for each slice ties its parameters to its name in the union.
const BUILD_SNAPSHOT_INPUT: {
  readonly [K in EngineSliceId]: (
    params: EngineSliceParamsMap[K] | undefined,
  ) => EngineGetSliceSnapshotInput;
} = {
  calendar: (params) => snapshotInput("calendar", params),
  contacts: (params) => snapshotInput("contacts", params),
  "document-history": (params) => snapshotInput("document-history", params),
  "document-session": (params) => snapshotInput("document-session", params),
  explorer: (params) => snapshotInput("explorer", params),
  favorites: (params) => snapshotInput("favorites", params),
  "org-manager": (params) => snapshotInput("org-manager", params),
  runtime: (params) => snapshotInput("runtime", params),
  "sync-queues": (params) => snapshotInput("sync-queues", params),
  "system-monitor": (params) => snapshotInput("system-monitor", params),
};

export function buildEngineSliceSnapshotInput<K extends EngineSliceId>(
  slice: K,
  params: EngineSliceParamsMap[K] | undefined,
): EngineGetSliceSnapshotInput {
  return BUILD_SNAPSHOT_INPUT[slice](params);
}

function isSnapshotOfSlice<K extends EngineSliceId>(
  slice: K,
  snapshot: EngineSliceSnapshot,
): snapshot is EngineSliceSnapshot & EngineSliceSnapshot<K> {
  return snapshot.slice === slice;
}

export function narrowEngineSliceSnapshot<K extends EngineSliceId>(
  slice: K,
  snapshot: EngineSliceSnapshot,
): EngineSliceSnapshot<K> | null {
  return isSnapshotOfSlice(slice, snapshot) ? snapshot : null;
}

export function dispatchEngineSliceSnapshot(
  engine: EngineSliceMethods,
  input: EngineGetSliceSnapshotInput,
): EngineSliceSnapshot {
  return engine.getSliceSnapshot(input.slice, input.params);
}

export function dispatchAsyncEngineSliceSnapshot(
  engine: {
    getSliceSnapshot<K extends EngineSliceId>(
      slice: K,
      params?: EngineSliceParamsMap[K],
    ): Promise<EngineSliceSnapshot<K>>;
  },
  input: EngineGetSliceSnapshotInput,
): Promise<EngineSliceSnapshot> {
  return engine.getSliceSnapshot(input.slice, input.params);
}

/**
 * Filters raw invalidation keys down to a deduplicated list of canonical
 * {@link EngineSliceId} values. Mirrors `push_host_effect_slices` in Rust
 * `slice_dirty.rs`.
 */
export function expandEngineSliceInvalidationKeys(
  rawKeys: ReadonlyArray<string>,
): ReadonlyArray<EngineSliceId> {
  const canonical = new Set<EngineSliceId>();
  for (const key of rawKeys) {
    if (isEngineSliceId(key)) {
      canonical.add(key);
    }
  }
  return Array.from(canonical);
}

/** Indexes `listSliceRevisions()` entries by slice ID for fast diffing. */
export function indexEngineSliceRevisions(
  entries: ReadonlyArray<EngineSliceRevisionEntry>,
): Map<EngineSliceId, number> {
  const map = new Map<EngineSliceId, number>();
  for (const entry of entries) {
    map.set(entry.slice, entry.revision);
  }
  return map;
}

/** Returns every {@link EngineSliceId} whose revision changed between `before` and `after`. */
export function diffEngineSliceRevisions(
  before: ReadonlyMap<EngineSliceId, number>,
  after: ReadonlyArray<EngineSliceRevisionEntry>,
): ReadonlyArray<EngineSliceId> {
  const dirty: EngineSliceId[] = [];
  for (const entry of after) {
    if (before.get(entry.slice) !== entry.revision) {
      dirty.push(entry.slice);
    }
  }
  return dirty;
}
