import {
  ENGINE_SLICE_IDS,
  type EngineSliceId,
  type EngineSliceMethods,
  type EngineSliceParamsMap,
  type EngineSliceRevisionEntry,
  type EngineSliceSnapshot,
  type EngineSliceView,
  isEngineSliceId,
} from "./engineSliceTypes";

/** Correlated `(slice, params)` input union for `getSliceSnapshot`. */
export type EngineGetSliceSnapshotInput = {
  readonly [K in EngineSliceId]: {
    readonly slice: K;
    readonly params?: EngineSliceParamsMap[K];
  };
}[EngineSliceId];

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

const BUILD_SNAPSHOT_INPUT: {
  readonly [K in EngineSliceId]: (
    params: EngineSliceParamsMap[K] | undefined,
  ) => EngineGetSliceSnapshotInput;
} = {
  calendar: (params) =>
    params !== undefined
      ? { params, slice: "calendar" }
      : { slice: "calendar" },
  contacts: (params) =>
    params !== undefined
      ? { params, slice: "contacts" }
      : { slice: "contacts" },
  "document-history": (params) =>
    params !== undefined
      ? { params, slice: "document-history" }
      : { slice: "document-history" },
  "document-session": (params) =>
    params !== undefined
      ? { params, slice: "document-session" }
      : { slice: "document-session" },
  explorer: (params) =>
    params !== undefined
      ? { params, slice: "explorer" }
      : { slice: "explorer" },
  favorites: (params) =>
    params !== undefined
      ? { params, slice: "favorites" }
      : { slice: "favorites" },
  "org-manager": (params) =>
    params !== undefined
      ? { params, slice: "org-manager" }
      : { slice: "org-manager" },
  runtime: (params) =>
    params !== undefined ? { params, slice: "runtime" } : { slice: "runtime" },
  "sync-queues": (params) =>
    params !== undefined
      ? { params, slice: "sync-queues" }
      : { slice: "sync-queues" },
  "system-monitor": (params) =>
    params !== undefined
      ? { params, slice: "system-monitor" }
      : { slice: "system-monitor" },
};

export function buildEngineSliceSnapshotInput<K extends EngineSliceId>(
  slice: K,
  params: EngineSliceParamsMap[K] | undefined,
): EngineGetSliceSnapshotInput {
  return BUILD_SNAPSHOT_INPUT[slice](params);
}

const NARROW_SNAPSHOT: {
  readonly [K in EngineSliceId]: (
    snapshot: EngineSliceSnapshot,
  ) => EngineSliceSnapshot<K> | null;
} = {
  calendar: (s) => (s.slice === "calendar" ? s : null),
  contacts: (s) => (s.slice === "contacts" ? s : null),
  "document-history": (s) => (s.slice === "document-history" ? s : null),
  "document-session": (s) => (s.slice === "document-session" ? s : null),
  explorer: (s) => (s.slice === "explorer" ? s : null),
  favorites: (s) => (s.slice === "favorites" ? s : null),
  "org-manager": (s) => (s.slice === "org-manager" ? s : null),
  runtime: (s) => (s.slice === "runtime" ? s : null),
  "sync-queues": (s) => (s.slice === "sync-queues" ? s : null),
  "system-monitor": (s) => (s.slice === "system-monitor" ? s : null),
};

export function narrowEngineSliceSnapshot<K extends EngineSliceId>(
  slice: K,
  snapshot: EngineSliceSnapshot,
): EngineSliceSnapshot<K> | null {
  return NARROW_SNAPSHOT[slice](snapshot);
}

export function dispatchEngineSliceSnapshot(
  engine: EngineSliceMethods,
  input: EngineGetSliceSnapshotInput,
): EngineSliceSnapshot {
  switch (input.slice) {
    case "runtime":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "explorer":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "document-session":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "document-history":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "calendar":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "sync-queues":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "org-manager":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "favorites":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "contacts":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "system-monitor":
      return engine.getSliceSnapshot(input.slice, input.params);
  }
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
  switch (input.slice) {
    case "runtime":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "explorer":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "document-session":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "document-history":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "calendar":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "sync-queues":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "org-manager":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "favorites":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "contacts":
      return engine.getSliceSnapshot(input.slice, input.params);
    case "system-monitor":
      return engine.getSliceSnapshot(input.slice, input.params);
  }
}

const LEGACY_SLICE_EXPANSIONS: ReadonlyMap<
  string,
  ReadonlyArray<EngineSliceId>
> = new Map<string, ReadonlyArray<EngineSliceId>>([
  ["blobs", ["document-session", "system-monitor"]],
  ["containers", ["explorer", "favorites", "org-manager", "system-monitor"]],
  [
    "documents",
    [
      "explorer",
      "document-session",
      "document-history",
      "calendar",
      "favorites",
      "contacts",
      "sync-queues",
      "system-monitor",
    ],
  ],
]);

/**
 * Normalizes canonical {@link EngineSliceId} keys or, when no canonical slice
 * IDs are present, legacy coarse invalidation tokens (`"containers"`,
 * `"documents"`, `"blobs"`) into a deduplicated list of canonical slice IDs.
 * Mirrors `push_effect_slices` in Rust `commands_slices.rs`.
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
  if (canonical.size > 0) {
    return Array.from(canonical);
  }
  const expanded = new Set<EngineSliceId>();
  for (const key of rawKeys) {
    const slices = LEGACY_SLICE_EXPANSIONS.get(key);
    if (slices) {
      for (const slice of slices) {
        expanded.add(slice);
      }
    }
  }
  return Array.from(expanded);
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

const ALL_SLICE_AND_LEGACY_KEYS: ReadonlyArray<string> = [
  ...ENGINE_SLICE_IDS,
  "containers",
  "documents",
  "blobs",
];

export interface DirtySliceSaveHints {
  readonly documentKind?: string | undefined;
  readonly contactProjected?: boolean | undefined;
  readonly contactChanged?: boolean | undefined;
  readonly calendarItemCount?: number | undefined;
  readonly calendarChanged?: boolean | undefined;
  /** For `openDocumentSession`: `true` iff a new document was persisted to SQLite. */
  readonly created?: boolean | undefined;
  /** For `applyDocumentSessionEdit`: `false` for `stageOnly` / `markRelinkedElsewhere`. */
  readonly persisted?: boolean | undefined;
  /** For `runIndexBackfillBatch`: explicit override, or derived from processed/pruned counts. */
  readonly backfillChanged?: boolean | undefined;
  readonly processedDocuments?: number | undefined;
  readonly processedContainers?: number | undefined;
  readonly prunedDocumentOrphans?: number | undefined;
  readonly prunedContainerOrphans?: number | undefined;
}

function dirtySlicesForSaveDocument(
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  const slices: string[] = [
    "explorer",
    "document-session",
    "document-history",
    "favorites",
    "sync-queues",
    "system-monitor",
    "documents",
  ];
  if (
    saveHints?.contactChanged ||
    saveHints?.contactProjected ||
    saveHints?.documentKind === "contact"
  ) {
    slices.push("contacts");
  }
  if (
    saveHints?.calendarChanged ||
    (saveHints?.calendarItemCount ?? 0) > 0 ||
    saveHints?.documentKind === "calendar" ||
    saveHints?.documentKind === "event"
  ) {
    slices.push("calendar");
  }
  return slices;
}

/**
 * Computes canonical {@link EngineSliceId} keys (plus backward-compatible
 * coarse tokens `"containers"`, `"documents"`, `"blobs"`) invalidated by a
 * succeeded Rust engine command. Mirrors `dirty_slices_for_command` in Rust.
 */
export function dirtyEngineSlicesForMethod(
  method: string,
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  switch (method) {
    case "migrateSchema":
    case "restoreBackup":
    case "clearSession":
      return ALL_SLICE_AND_LEGACY_KEYS;
    case "upsertContainer":
    case "recordContainerTombstone":
      return [
        "explorer",
        "favorites",
        "org-manager",
        "system-monitor",
        "containers",
      ];
    case "deleteContainers":
      return [
        "explorer",
        "document-session",
        "favorites",
        "contacts",
        "org-manager",
        "sync-queues",
        "system-monitor",
        "containers",
      ];
    case "saveDocument":
      return dirtySlicesForSaveDocument(saveHints);
    case "openDocumentSession":
      return saveHints?.created === true
        ? dirtySlicesForSaveDocument(saveHints)
        : [];
    case "applyDocumentSessionEdit":
      return saveHints?.persisted === false
        ? ["document-session"]
        : dirtySlicesForSaveDocument(saveHints);
    case "runIndexBackfillBatch": {
      const changed =
        saveHints?.backfillChanged === true ||
        (saveHints?.processedDocuments ?? 0) > 0 ||
        (saveHints?.processedContainers ?? 0) > 0 ||
        (saveHints?.prunedDocumentOrphans ?? 0) > 0 ||
        (saveHints?.prunedContainerOrphans ?? 0) > 0;
      return changed ? ["explorer", "calendar", "system-monitor"] : [];
    }
    case "deleteDocument":
      return [
        "explorer",
        "document-session",
        "document-history",
        "calendar",
        "favorites",
        "contacts",
        "sync-queues",
        "system-monitor",
        "documents",
      ];
    case "setDocumentContainerLinks":
      return [
        "explorer",
        "document-session",
        "favorites",
        "contacts",
        "documents",
      ];
    case "setOrgSyncPause":
      return ["runtime", "org-manager", "sync-queues", "system-monitor"];
    case "writeBlob":
    case "deleteBlob":
      return ["blobs"];
    case "syncStart":
    case "syncSetSession":
    case "syncNow":
    case "syncLogout":
      return ["runtime", "sync-queues", "system-monitor"];
    default:
      return [];
  }
}
