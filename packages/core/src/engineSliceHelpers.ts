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
  /** For `discardRecoveryFolder` / `discardUnreadablePolicyJournal`: whether a row was discarded. */
  readonly discarded?: boolean | undefined;
  /** For `abandonPolicyJournal`: whether a row was abandoned. */
  readonly abandoned?: boolean | undefined;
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

const STATIC_DIRTY_SLICES_BY_METHOD: Readonly<
  Record<string, ReadonlyArray<string>>
> = {
  clearSession: ALL_SLICE_AND_LEGACY_KEYS,
  deleteBlob: ["blobs"],
  deleteContainers: [
    "explorer",
    "document-session",
    "favorites",
    "contacts",
    "org-manager",
    "sync-queues",
    "system-monitor",
    "containers",
  ],
  deleteDocument: [
    "explorer",
    "document-session",
    "document-history",
    "calendar",
    "favorites",
    "contacts",
    "sync-queues",
    "system-monitor",
    "documents",
  ],
  finishBackupRestore: ALL_SLICE_AND_LEGACY_KEYS,
  migrateSchema: ALL_SLICE_AND_LEGACY_KEYS,
  recordContainerTombstone: [
    "explorer",
    "favorites",
    "org-manager",
    "system-monitor",
    "containers",
  ],
  remoteAuthWorkflow: ["runtime", "sync-queues", "system-monitor"],
  remoteContainerMutation: ["runtime", "sync-queues", "system-monitor"],
  remoteOrgWorkflow: ["runtime", "sync-queues", "system-monitor"],
  remoteRootAdmin: ["runtime", "sync-queues", "system-monitor"],
  restoreBackup: ALL_SLICE_AND_LEGACY_KEYS,
  setContainerPrimaryDocument: [
    "explorer",
    "favorites",
    "sync-queues",
    "system-monitor",
  ],
  setDocumentContainerLinks: [
    "explorer",
    "document-session",
    "favorites",
    "contacts",
    "documents",
  ],
  setOrgSyncPause: ["runtime", "org-manager", "sync-queues", "system-monitor"],
  syncInstallCredentials: ["runtime", "sync-queues", "system-monitor"],
  syncLogout: ["runtime", "sync-queues", "system-monitor"],
  syncNow: ["runtime", "sync-queues", "system-monitor"],
  syncSetSession: ["runtime", "sync-queues", "system-monitor"],
  syncStart: ["runtime", "sync-queues", "system-monitor"],
  upsertContainer: [
    "explorer",
    "favorites",
    "org-manager",
    "system-monitor",
    "containers",
  ],
  writeBlob: ["blobs"],
};

function dirtySlicesForBackfill(
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  const changed =
    saveHints?.backfillChanged === true ||
    (saveHints?.processedDocuments ?? 0) > 0 ||
    (saveHints?.processedContainers ?? 0) > 0 ||
    (saveHints?.prunedDocumentOrphans ?? 0) > 0 ||
    (saveHints?.prunedContainerOrphans ?? 0) > 0;
  return changed ? ["explorer", "calendar", "system-monitor"] : [];
}

/**
 * Computes canonical {@link EngineSliceId} keys (plus backward-compatible
 * coarse tokens `"containers"`, `"documents"`, `"blobs"`) invalidated by a
 * succeeded Rust engine command. Mirrors `dirty_slices_for_command` in Rust.
 *
 * Note: for `remote*` workflow commands, dynamic domain invalidations emitted
 * in `status.effects` (`invalidateSlices`) are delivered through the sync
 * effect runner and `listSliceRevisions()` diffs in direct/remote transports
 * in addition to these baseline sync-runtime slice keys.
 */
export function dirtyEngineSlicesForMethod(
  method: string,
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  const staticSlices = Object.hasOwn(STATIC_DIRTY_SLICES_BY_METHOD, method)
    ? STATIC_DIRTY_SLICES_BY_METHOD[method]
    : undefined;
  if (staticSlices !== undefined) {
    return staticSlices;
  }
  switch (method) {
    case "discardRecoveryFolder":
      return saveHints?.discarded === false
        ? []
        : [
            "explorer",
            "document-session",
            "favorites",
            "org-manager",
            "sync-queues",
            "system-monitor",
          ];
    case "abandonPolicyJournal":
      return saveHints?.abandoned === false
        ? []
        : ["org-manager", "system-monitor"];
    case "discardUnreadablePolicyJournal":
      return saveHints?.discarded === false
        ? []
        : ["org-manager", "system-monitor"];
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
    case "runIndexBackfillBatch":
      return dirtySlicesForBackfill(saveHints);
    default:
      return [];
  }
}
