import { ENGINE_SLICE_IDS } from "./engineSliceTypes";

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
  /** For `openDocumentSession` / `bootstrapLocalRootContainer` / `ensureSystemContainer`: `true` iff a new row was persisted. */
  readonly created?: boolean | undefined;
  /** For `ensureSystemContainer`: `true` iff a local-only folder was promoted. */
  readonly promoted?: boolean | undefined;
  /** For `ensureSystemContainer`: `true` iff a container-create intent was enqueued. */
  readonly intentEnqueued?: boolean | undefined;
  /** For `ensureSystemContainer`: `true` iff folder metadata was updated. */
  readonly metadataUpdated?: boolean | undefined;
  /** For `ensureSystemContainer`: `true` iff documents moved into the folder. */
  readonly documentsMoved?: boolean | undefined;
  /** For `applyDocumentSessionEdit`: `false` for `stageOnly` / `markRelinkedElsewhere`. */
  readonly persisted?: boolean | undefined;
  /** For `applyDocumentSessionEdit`: `true` when `baseVersion` did not match and nothing changed. */
  readonly overtaken?: boolean | undefined;
  /** For `runIndexBackfillBatch`: explicit override, or derived from processed/pruned counts. */
  readonly backfillChanged?: boolean | undefined;
  readonly processedDocuments?: number | undefined;
  readonly processedContainers?: number | undefined;
  readonly prunedDocumentOrphans?: number | undefined;
  readonly prunedContainerOrphans?: number | undefined;
  /** For `restoreDocumentContent`: `false` when restored content already matched the live doc. */
  readonly changed?: boolean | undefined;
  /** For `discardRecoveryFolder` / `discardUnreadablePolicyJournal`: whether a row was discarded. */
  readonly discarded?: boolean | undefined;
  /** For `abandonPolicyJournal`: whether a row was abandoned. */
  readonly abandoned?: boolean | undefined;
  /** For `dismissLocalSyncNotice`: whether a notice row was dismissed. */
  readonly dismissed?: boolean | undefined;
  /** For `confirmHeldPlace`: whether a held place matched and was cleared. */
  readonly confirmed?: boolean | undefined;
  /** For `clearDownloadHistory` / `clearBlobThumbnails`: whether any rows were cleared. */
  readonly cleared?: boolean | undefined;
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

const SYNC_RUNTIME_SLICES: ReadonlyArray<string> = [
  "runtime",
  "sync-queues",
  "system-monitor",
];

const SYNC_CREDENTIALS_SLICES: ReadonlyArray<string> = [
  ...SYNC_RUNTIME_SLICES,
  "document-session",
  "document-history",
];

const CONTAINER_MUTATION_SLICES: ReadonlyArray<string> = [
  "explorer",
  "favorites",
  "org-manager",
  "sync-queues",
  "system-monitor",
  "containers",
];

const CONTAINER_PURGE_SLICES: ReadonlyArray<string> = [
  "explorer",
  "document-session",
  "document-history",
  "calendar",
  "favorites",
  "contacts",
  "org-manager",
  "sync-queues",
  "system-monitor",
  "containers",
  "documents",
];

const STATIC_DIRTY_SLICES_BY_METHOD: Readonly<
  Record<string, ReadonlyArray<string>>
> = {
  cancelContainerMove: CONTAINER_MUTATION_SLICES,
  clearRemoteSyncState: ALL_SLICE_AND_LEGACY_KEYS,
  clearSession: ALL_SLICE_AND_LEGACY_KEYS,
  createChildContainer: CONTAINER_MUTATION_SLICES,
  deleteBlob: ["blobs"],
  deleteBlobThumbnail: ["explorer", "document-session"],
  deleteContainer: CONTAINER_PURGE_SLICES,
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
  emptyTrash: CONTAINER_PURGE_SLICES,
  finishBackupRestore: ALL_SLICE_AND_LEGACY_KEYS,
  migrateSchema: ALL_SLICE_AND_LEGACY_KEYS,
  moveContainer: CONTAINER_MUTATION_SLICES,
  purgeContainer: CONTAINER_PURGE_SLICES,
  purgeDocument: CONTAINER_PURGE_SLICES,
  recordBlobThumbnail: ["explorer", "document-session"],
  relinkDocument: [
    "explorer",
    "document-session",
    "calendar",
    "favorites",
    "contacts",
    "sync-queues",
    "system-monitor",
    "documents",
  ],
  remoteAuthWorkflow: SYNC_RUNTIME_SLICES,
  remoteContainerMutation: SYNC_RUNTIME_SLICES,
  remoteOrgWorkflow: SYNC_RUNTIME_SLICES,
  remoteRootAdmin: SYNC_RUNTIME_SLICES,
  renameContainer: CONTAINER_MUTATION_SLICES,
  restoreBackup: ALL_SLICE_AND_LEGACY_KEYS,
  seedLocalContinuity: ALL_SLICE_AND_LEGACY_KEYS,
  seedLocalSyncRefusals: ALL_SLICE_AND_LEGACY_KEYS,
  setContainerIcon: CONTAINER_MUTATION_SLICES,
  setContainerPrimaryDocument: [
    "explorer",
    "favorites",
    "sync-queues",
    "system-monitor",
  ],
  setIdentityAccountBinding: ["runtime", "explorer", "system-monitor"],
  setOrgSyncPause: ["runtime", "org-manager", "sync-queues", "system-monitor"],
  syncInstallCredentials: SYNC_CREDENTIALS_SLICES,
  syncLogout: SYNC_CREDENTIALS_SLICES,
  syncNow: SYNC_RUNTIME_SLICES,
  syncRefreshRootLane: SYNC_RUNTIME_SLICES,
  syncRequestAttachmentSync: SYNC_RUNTIME_SLICES,
  syncRequestDocumentSync: SYNC_RUNTIME_SLICES,
  syncSetOnline: SYNC_RUNTIME_SLICES,
  recordSecurityIncident: ["system-monitor"],
  syncSetSession: SYNC_CREDENTIALS_SLICES,
  syncStart: SYNC_CREDENTIALS_SLICES,
  syncWantGroupNames: SYNC_RUNTIME_SLICES,
  upsertContainer: [
    "explorer",
    "favorites",
    "org-manager",
    "system-monitor",
    "containers",
  ],
  writeBlob: ["blobs"],
};

function dirtySlicesForEnsureSystemContainer(
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  if (saveHints?.documentsMoved === true) return CONTAINER_PURGE_SLICES;
  const mutated =
    saveHints?.created === true ||
    saveHints?.promoted === true ||
    saveHints?.intentEnqueued === true ||
    saveHints?.metadataUpdated === true;
  return mutated ? CONTAINER_MUTATION_SLICES : [];
}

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

const CONDITIONAL_DIRTY_SLICES: Readonly<
  Record<
    string,
    {
      readonly flag: keyof DirtySliceSaveHints;
      readonly slices: ReadonlyArray<string>;
    }
  >
> = {
  abandonPolicyJournal: {
    flag: "abandoned",
    slices: ["org-manager", "system-monitor"],
  },
  bootstrapLocalRootContainer: {
    flag: "created",
    slices: [
      "explorer",
      "favorites",
      "org-manager",
      "system-monitor",
      "containers",
    ],
  },
  clearBlobThumbnails: {
    flag: "cleared",
    slices: ["explorer", "document-session"],
  },
  clearDownloadHistory: {
    flag: "cleared",
    slices: ["sync-queues"],
  },
  confirmHeldPlace: {
    flag: "confirmed",
    slices: ["explorer", "document-session", "sync-queues", "system-monitor"],
  },
  discardBlockedContainerCreate: {
    flag: "discarded",
    slices: CONTAINER_MUTATION_SLICES,
  },
  discardRecoveryFolder: {
    flag: "discarded",
    slices: [
      "explorer",
      "document-session",
      "favorites",
      "org-manager",
      "sync-queues",
      "system-monitor",
    ],
  },
  discardUnreadablePolicyJournal: {
    flag: "discarded",
    slices: ["org-manager", "system-monitor"],
  },
  dismissLocalSyncNotice: {
    flag: "dismissed",
    slices: ["sync-queues", "system-monitor"],
  },
};

function dirtySlicesForSessionEdit(
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  if (saveHints?.overtaken === true) return [];
  return saveHints?.persisted === false
    ? ["document-session"]
    : dirtySlicesForSaveDocument(saveHints);
}

/**
 * Computes canonical {@link EngineSliceId} keys (plus backward-compatible
 * coarse tokens `"containers"`, `"documents"`, `"blobs"`) invalidated by a
 * succeeded Rust engine command. Mirrors Rust's per-command slice attribution
 * (`dirty_slices_for_document_write`, `bump_slices` in `proto_*` handlers, and
 * `finalize_sync_workflow_slices` in `sync/proto_sync_helpers.rs`).
 */
export function dirtyEngineSlicesForMethod(
  method: string,
  saveHints?: DirtySliceSaveHints,
): ReadonlyArray<string> {
  if (Object.hasOwn(STATIC_DIRTY_SLICES_BY_METHOD, method)) {
    return STATIC_DIRTY_SLICES_BY_METHOD[method] ?? [];
  }
  if (Object.hasOwn(CONDITIONAL_DIRTY_SLICES, method)) {
    const entry = CONDITIONAL_DIRTY_SLICES[method];
    if (!entry) return [];
    return saveHints?.[entry.flag] === false ? [] : entry.slices;
  }
  switch (method) {
    case "copyDocument":
    case "saveDocument":
      return dirtySlicesForSaveDocument(saveHints);
    case "restoreDocumentContent":
      return saveHints?.changed === false
        ? []
        : dirtySlicesForSaveDocument(saveHints);
    case "openDocumentSession":
      return saveHints?.created === true
        ? dirtySlicesForSaveDocument(saveHints)
        : [];
    case "applyDocumentSessionEdit":
      return dirtySlicesForSessionEdit(saveHints);
    case "ensureSystemContainer":
      return dirtySlicesForEnsureSystemContainer(saveHints);
    case "runIndexBackfillBatch":
      return dirtySlicesForBackfill(saveHints);
    default:
      return [];
  }
}
