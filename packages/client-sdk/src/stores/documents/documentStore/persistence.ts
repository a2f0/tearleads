import {
  encodeVersionVector,
  exportUpdatesSince,
  mergeVersionVectors,
  satisfiesVersionVector,
} from "@tearleads/loro";
import { DEFAULT_DOCUMENT_KIND } from "../../../data/documents/documentConstants";
import {
  type DocumentProjectorRegistry,
  projectStoredDocumentState,
} from "../../../data/documents/documentKinds";
import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { normalizeEffectiveAccessLevel } from "../../../data/keying/accessLevel";
import { errorMessage } from "../../../data/shared/errorMessage";
import {
  type DocumentRecord,
  type ExecSql,
  enqueuePendingDocumentUpdate,
  listPendingDocumentUpdates,
  persistDocumentState,
  type QueuedPendingUpdateRecord,
  runSerializedSqlMutation,
} from "../../../workflows/documents";
import { requestDocumentStoreSync } from "../registry";
import { maybeCompactDocumentHistory } from "./history/documentHistoryCompaction";
import {
  importDurableDocumentHistory,
  installDurableDocumentReload,
} from "./history/durableDocumentReload";
import { runDocumentOrphanMaintenance } from "./orphanMaintenance";
import {
  type DocumentState,
  type DocumentStoreState,
  markDocumentStoreRemoved,
  type PersistedDocumentRecord,
  type SaveDocumentRecordOptions,
  setReadySnapshot,
} from "./state";
import { createFreshPeerStoredDocument } from "./storedDocument";
import { createdRemoteIdentityPersistenceHooks } from "./sync/createdRemoteIdentity";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationCurrent as isSyncGenerationCurrent,
} from "./sync/syncGeneration";

/** The title Explorer lists for a stored record. */
export function documentTitleFromRecord(
  record: DocumentRecord,
  documentProjectors: DocumentProjectorRegistry,
): string {
  return (
    record.title ??
    projectStoredDocumentState(
      {
        documentKind: record.documentKind ?? DEFAULT_DOCUMENT_KIND,
        structuredFields: {},
        text: record.text,
      },
      documentProjectors,
    ).title
  );
}

export function documentSummaryFromRecord(
  record: DocumentRecord,
  updatedAt: string,
  documentProjectors: DocumentProjectorRegistry,
): DocumentSummary {
  return {
    accessStateHash: record.accessStateHash ?? null,
    effectiveAccessLevel: normalizeEffectiveAccessLevel(
      record.effectiveAccessLevel,
    ),
    icon: record.icon && record.icon.length > 0 ? record.icon : null,
    id: record.id,
    containerId: record.containerId,
    documentKind: record.documentKind ?? DEFAULT_DOCUMENT_KIND,
    documentId: record.documentId,
    title: documentTitleFromRecord(record, documentProjectors),
    updatedAt,
  };
}

function toPersistedDocumentRecord(
  persisted: NonNullable<Awaited<ReturnType<typeof persistDocumentState>>>,
): PersistedDocumentRecord {
  const { record, updatedAt } = persisted;
  return {
    ...(persisted.creationSuperseded
      ? { creationSuperseded: true as const }
      : {}),
    historyRestoreState: persisted.historyRestoreState,
    ...(persisted.pullContinuationSuperseded
      ? { pullContinuationSuperseded: true as const }
      : {}),
    record,
    ...(persisted.syncIdentitySuperseded
      ? { syncIdentitySuperseded: true as const }
      : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function pendingBaseVersionForSave(
  state: DocumentStoreState,
  options: SaveDocumentRecordOptions,
): string | null {
  let pendingBaseVersion =
    options.pendingBaseVersionOverride === undefined
      ? state.pendingBaseVersion
      : options.pendingBaseVersionOverride;
  if (options.pendingUpdate) {
    // This exact delta and the marker commit together. Use its captured end,
    // not the live doc (which may already contain a later, unqueued edit).
    pendingBaseVersion = mergeVersionVectors([
      ...(pendingBaseVersion === null ? [] : [pendingBaseVersion]),
      options.pendingUpdate.partialEndVersionVector,
    ]);
  }
  return pendingBaseVersion;
}

type PersistDocumentRecordOptions = SaveDocumentRecordOptions & {
  assignsCreatedRemoteDocumentId?: boolean | undefined;
};

// Nullable without a generation too: an update-persist refuses (returns
// null) when the durable row was deleted while the persist was queued — the
// resurrect guard in persistDocumentState — so callers must stop follow-up
// state changes on null.
export async function saveDocumentRecord(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  patch: Partial<DocumentRecord> = {},
  options: PersistDocumentRecordOptions = {},
  expectedGeneration?: DocumentStoreSyncGeneration,
  commitSideEffect?: (transactionExecSql: ExecSql) => Promise<void>,
): Promise<PersistedDocumentRecord | null> {
  const isCurrent = () =>
    (!expectedGeneration ||
      isSyncGenerationCurrent(state, expectedGeneration)) &&
    options.stillCurrent?.() !== false;
  const createsPlacement = state.record === null;
  const previousDocumentId = state.record?.documentId ?? null;
  const pendingBaseVersion = pendingBaseVersionForSave(state, options);
  const persistenceInput = {
    acceptedPendingUpdateIds: options.acceptedPendingUpdateIds,
    attachmentRemoval: options.attachmentRemoval,
    attachmentStaging: options.attachmentStaging,
    ...createdRemoteIdentityPersistenceHooks({
      assignsCreatedRemoteDocumentId:
        options.assignsCreatedRemoteDocumentId === true,
      currentDoc,
      isCurrent,
      previousDocumentId,
      state,
    }),
    clearRestoredFromBackup: options.clearRestoredFromBackup,
    clearSyncFailure: options.clearSyncFailure,
    ...(commitSideEffect ? { commitSideEffect } : {}),
    committedVersions: options.committedVersions,
    containerId: state.runtime.state.containerId,
    currentDoc,
    currentRecord: state.record,
    deleteDocumentPlacements: state.runtime.deleteDocumentPlacements,
    documentProjectors: state.runtime.infra.documentProjectors,
    execSql: state.runtime.infra.execSql,
    expectedSyncState: options.expectedSyncState,
    historyCheckpoint: options.historyCheckpoint,
    historyUpdateOrigin: options.historyUpdateOrigin,
    historyUpdates: options.historyUpdates,
    pendingUpdate: options.pendingUpdate,
    localId: state.localId,
    // Persist the durable outgoing-delta marker with every snapshot write so a
    // restart restores it (see initializeDocumentStore). A device-first
    // deferRemoteSync write leaves it BEHIND the snapshot version on purpose;
    // retaining state.pendingBaseVersion without a pendingUpdate lets an edit
    // re-derive that deferred op after a restart instead of dropping it.
    patch: { ...patch, pendingBaseVersion },
    persistence: state.persistence,
  };
  const persistedDocumentState =
    expectedGeneration || options.stillCurrent
      ? await persistDocumentState({
          ...persistenceInput,
          // persistDocumentState rechecks after its own pre-save awaits and then
          // immediately claims the executor mutation queue. A reset before that
          // point aborts; a reset afterward cannot let replacement writes overtake.
          canStartDurableMutation: isCurrent,
        })
      : await persistDocumentState(persistenceInput);
  if (!persistedDocumentState) {
    // With a stale generation the teardown that invalidated it owns the
    // state. A refused birth never owned a durable row and remains retryable.
    // For an existing record, refusal means another subsystem deleted its
    // durable row (the resurrect guard): retire that store so callers cannot
    // keep advancing state or syncing a document that no longer exists.
    if (!createsPlacement && isCurrent()) {
      markDocumentStoreRemoved(state);
    }
    void runDocumentOrphanMaintenance(state);
    return null;
  }
  const { record: nextRecord, updatedAt } = persistedDocumentState;
  if (!isCurrent()) {
    return null;
  }

  state.record = persistedDocumentState.record;
  state.pullContinuation = nextRecord.pullContinuation ?? null;
  if (persistedDocumentState.pullContinuationSuperseded) {
    state.pendingBaseVersion =
      nextRecord.pendingBaseVersion ?? nextRecord.snapshotEndVersion;
  }
  if (previousDocumentId !== nextRecord.documentId) {
    state.effects.registerDocumentIdentity(
      state.runtime.state.domainScope,
      nextRecord.id,
      nextRecord.documentId,
    );
  }
  if (updatedAt !== undefined) {
    state.effects.emitPersistedDocument(
      state.runtime.state.domainScope,
      documentSummaryFromRecord(
        nextRecord,
        updatedAt,
        state.runtime.infra.documentProjectors,
      ),
      createsPlacement ||
        Object.hasOwn(patch, "containerId") ||
        previousDocumentId !== nextRecord.documentId,
    );
  }
  return toPersistedDocumentRecord(persistedDocumentState);
}

async function reloadSupersededDocumentState(
  state: DocumentStoreState,
  isCurrent: () => boolean,
  historyRestoreState: PersistedDocumentRecord["historyRestoreState"],
  previousDocumentId: string | null,
  durableRecord: DocumentRecord,
): Promise<DocumentState | null> {
  if (historyRestoreState === undefined) {
    throw new Error("Superseded document state omitted its durable history");
  }
  const replacementDoc = await createFreshPeerStoredDocument();
  importDurableDocumentHistory(replacementDoc, historyRestoreState);
  if (!isCurrent()) {
    return null;
  }
  installDurableDocumentReload({
    durableRecord,
    previousDocumentId,
    preserveQueuedWritesWhenIdentityMatches: true,
    registerIdentityChange: false,
    replacementDoc,
    state,
  });
  return replacementDoc;
}

export async function persistDocument(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  patch: Partial<DocumentRecord> = {},
  options: PersistDocumentRecordOptions = {},
  expectedGeneration?: DocumentStoreSyncGeneration,
  commitSideEffect?: (transactionExecSql: ExecSql) => Promise<void>,
): Promise<PersistedDocumentRecord | null> {
  const isCurrent = () =>
    (!expectedGeneration ||
      isSyncGenerationCurrent(state, expectedGeneration)) &&
    options.stillCurrent?.() !== false;
  const previousDocumentId = state.record?.documentId ?? null;
  const persistedRecord = await saveDocumentRecord(
    state,
    currentDoc,
    patch,
    options,
    expectedGeneration,
    commitSideEffect,
  );
  return publishPersistedDocument(
    state,
    currentDoc,
    persistedRecord,
    previousDocumentId,
    options,
    isCurrent,
  );
}

/** Publish only after the durable claim succeeds and its live context remains. */
export async function publishPersistedDocument(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  persistedRecord: PersistedDocumentRecord | null,
  previousDocumentId: string | null,
  options: SaveDocumentRecordOptions,
  isCurrent: () => boolean,
): Promise<PersistedDocumentRecord | null> {
  if (!persistedRecord) return null;
  if (!isCurrent()) return null;

  if (
    persistedRecord.syncIdentitySuperseded ||
    persistedRecord.pullContinuationSuperseded
  ) {
    // Reload the winning durable checkpoint/tail on every CAS loss, including
    // another pane's history or security-context changes. A rejected sync
    // candidate remains isolated from the live document and editor.
    const replacementDoc = await reloadSupersededDocumentState(
      state,
      isCurrent,
      persistedRecord.historyRestoreState,
      previousDocumentId,
      persistedRecord.record,
    );
    if (!replacementDoc) return null;
    return persistedRecord;
  }

  setReadySnapshot(
    state,
    currentDoc,
    state.snapshot.syncing,
    options.preserveSnapshotText && !persistedRecord.pullContinuationSuperseded
      ? state.snapshot.text
      : persistedRecord.record.text,
    options.preserveSnapshotStructuredFields &&
      !persistedRecord.pullContinuationSuperseded
      ? state.snapshot.structuredFields
      : undefined,
  );
  // Compaction never fails the persist that triggered it: an unexpected
  // compaction error simply keeps the tail growing until a later pass
  // succeeds, and the content stays durable either way.
  try {
    await maybeCompactDocumentHistory(state, currentDoc, options.stillCurrent);
  } catch (error) {
    state.runtime.util.log(
      `Documents: history compaction skipped: ${errorMessage(error)}`,
    );
  }
  return persistedRecord;
}

export async function listPendingUpdates(
  state: DocumentStoreState,
): Promise<QueuedPendingUpdateRecord[]> {
  return listPendingDocumentUpdates({
    execSql: state.runtime.infra.execSql,
    localId: state.localId,
    persistence: state.persistence,
  });
}

/**
 * Export the outgoing delta for the current edit. The base is `pendingBaseVersion`
 * (the version through which ops are already durably enqueued or synced), NOT the
 * live doc version, so any delta orphaned by a prior failed enqueue is folded back
 * in here. In the success path the marker equals the pre-edit version, so this is
 * identical to exporting "since the last edit".
 *
 * Initialization sets `pendingBaseVersion` whenever it sets `doc`, and every
 * caller checks `doc` first, so the marker is non-null here. Assert that rather
 * than falling back to the live version: callers invoke this AFTER mutating the
 * doc, so a live-version fallback would export an empty (post-mutation) delta and
 * silently drop the edit.
 */
export function pendingDeltaSinceBase(
  state: DocumentStoreState,
  doc: DocumentState,
): Uint8Array {
  if (state.pendingBaseVersion === null) {
    throw new Error(
      "pendingDeltaSinceBase requires an initialized pendingBaseVersion",
    );
  }
  return exportUpdatesSince(doc, state.pendingBaseVersion);
}

/**
 * Advance the durable marker to the doc's current version. Call this ONLY after
 * an edit's delta has been durably enqueued and persisted, or after remote
 * updates have been imported (those ops are already on the server).
 */
export function advancePendingBaseVersion(
  state: DocumentStoreState,
  doc: DocumentState,
): void {
  state.pendingBaseVersion = encodeVersionVector(doc);
  clearCoveredUnsavedLocalEdits(state);
  // Every op through here is enqueued or remote, so a deferred birth is now
  // covered: lift its scheduled-sync hold and request the pass it skipped.
  if (state.deferInitialUpdate) {
    state.deferInitialUpdate = false;
    requestDocumentStoreSync(state);
  }
}

/** Clears `unsavedLocalEdits` once the durable marker covers all of `doc`. */
export function clearCoveredUnsavedLocalEdits(state: DocumentStoreState): void {
  if (
    state.doc &&
    state.pendingBaseVersion !== null &&
    satisfiesVersionVector(
      state.pendingBaseVersion,
      encodeVersionVector(state.doc),
    )
  ) {
    state.unsavedLocalEdits = false;
  }
}

/**
 * Runs a durable write either ungated — no generation: the caller serializes
 * with teardown via the write-chain drain, and the persistence implementation
 * may legitimately park inside the write WITHOUT holding the global mutation
 * mutex — or inside the serialized mutation with an in-mutex currency check:
 * a teardown (reset/discard) that already ran was ordered strictly before the
 * mutation claim and invalidated the generation, so a stale caller can no
 * longer slip its write in after the teardown's wipe; a write that wins the
 * ordering instead lands before the teardown and is wiped by it. Returns
 * whether the write ran.
 */
export async function withGenerationGuardedMutation(
  state: DocumentStoreState,
  expectedGeneration: DocumentStoreSyncGeneration | undefined,
  write: (execSql: ExecSql) => Promise<void>,
): Promise<boolean> {
  if (!expectedGeneration) {
    await write(state.runtime.infra.execSql);
    return true;
  }

  let ran = false;
  await runSerializedSqlMutation(
    state.runtime.infra.execSql,
    async (lockedExecSql) => {
      if (!isSyncGenerationCurrent(state, expectedGeneration)) {
        return;
      }
      await write(lockedExecSql);
      ran = true;
    },
  );
  return ran;
}

/**
 * Queues `update` for the store's document. `unlessQueued` queues nothing
 * when a queued local row already holds these exact bytes
 * (`enqueuePendingDocumentUpdate`).
 */
export async function enqueuePendingUpdate(
  state: DocumentStoreState,
  update: Uint8Array,
  expectedGeneration?: DocumentStoreSyncGeneration,
  options: { readonly unlessQueued?: boolean } = {},
): Promise<boolean> {
  const expectedDocumentId = state.record?.documentId;
  const expectedRecoveryGeneration = state.record?.recoveryGeneration ?? 0;
  if (expectedDocumentId === undefined) {
    return false;
  }
  let enqueued = false;
  const ran = await withGenerationGuardedMutation(
    state,
    expectedGeneration,
    async (execSql) => {
      enqueued = await enqueuePendingDocumentUpdate({
        execSql,
        expectedDocumentId,
        expectedRecoveryGeneration,
        localId: state.localId,
        persistence: state.persistence,
        ...(options.unlessQueued ? { unlessQueued: true } : {}),
        update,
      });
    },
  );
  return ran && enqueued;
}
