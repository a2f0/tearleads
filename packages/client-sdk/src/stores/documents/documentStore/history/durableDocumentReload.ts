import { base64ToBytes } from "@tearleads/encoding";
import { importSnapshot } from "@tearleads/loro";
import {
  importDocumentHistoryTailUpdates,
  retryWhileDatabaseBusy,
  runSerializedSqlMutation,
} from "../../../../workflows/documents";
import { noteDocumentStoreWrite } from "../reportWriteFailure";
import {
  type DocumentState,
  type DocumentStoreState,
  markDocumentStoreRemoved,
  notifyDocumentStoreListeners,
  stageReadySnapshot,
} from "../state";
import { createFreshPeerStoredDocument } from "../storedDocument";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationCurrent,
} from "../sync/syncGeneration";

type DurableDocumentRecord = NonNullable<
  Awaited<ReturnType<DocumentStoreState["persistence"]["loadDocument"]>>
>;
type DurableHistory = Awaited<
  ReturnType<DocumentStoreState["persistence"]["loadHistoryRestoreState"]>
>;

export type DocumentMutationSettlement =
  | { readonly flushEffects: () => void; readonly kind: "settled" }
  | { readonly flushEffects: () => void; readonly kind: "reloaded" };

export function importDurableDocumentHistory(
  replacementDoc: DocumentState,
  history: DurableHistory,
): void {
  if (history?.snapshot) {
    importSnapshot(replacementDoc, base64ToBytes(history.snapshot));
  }
  if (history) {
    importDocumentHistoryTailUpdates(
      replacementDoc,
      history.tailUpdates.map((update) => update.updateData),
    );
  }
}

function installDurableDocumentReload(input: {
  durableRecord: DurableDocumentRecord;
  previousDocumentId?: string | null | undefined;
  preserveQueuedWritesWhenIdentityMatches: boolean;
  registerIdentityChange?: boolean | undefined;
  replacementDoc: DocumentState;
  /** The replacement imported the live doc, unsaved local edits included. */
  retainsLiveDocEdits?: boolean | undefined;
  state: DocumentStoreState;
}): () => void {
  const { durableRecord, replacementDoc, state } = input;
  const previousDocumentId =
    input.previousDocumentId === undefined
      ? (state.record?.documentId ?? null)
      : input.previousDocumentId;
  const identityChanged = previousDocumentId !== durableRecord.documentId;
  const preserveQueuedWrites =
    input.preserveQueuedWritesWhenIdentityMatches && !identityChanged;
  if (!preserveQueuedWrites) {
    state.localWriteGeneration += 1;
    state.pendingLocalWrites = 0;
  }
  state.record = durableRecord;
  state.pullContinuation = durableRecord.pullContinuation ?? null;
  state.pendingBaseVersion =
    durableRecord.pendingBaseVersion ??
    (durableRecord.snapshotEndVersion.length > 0
      ? durableRecord.snapshotEndVersion
      : null);
  state.doc = replacementDoc;
  // Ops only the live doc held are gone unless the replacement imported them.
  if (!input.retainsLiveDocEdits) state.unsavedLocalEdits = false;
  state.writerProjection = null;
  const shouldRegisterIdentity =
    identityChanged && input.registerIdentityChange !== false;
  const preserveOptimisticProjection =
    preserveQueuedWrites && state.pendingLocalWrites > 0;
  const stagedSnapshot = stageReadySnapshot(
    state,
    replacementDoc,
    state.snapshot.syncing,
    preserveOptimisticProjection ? state.snapshot.text : undefined,
    preserveOptimisticProjection ? state.snapshot.structuredFields : undefined,
  );
  return () => {
    if (
      shouldRegisterIdentity &&
      state.record?.documentId === durableRecord.documentId
    ) {
      state.effects.registerDocumentIdentity(
        state.runtime.state.domainScope,
        durableRecord.id,
        durableRecord.documentId,
      );
    }
    if (stagedSnapshot !== null && state.snapshot === stagedSnapshot) {
      notifyDocumentStoreListeners(state);
    }
  };
}

export function settleDocumentRecordInMutation(input: {
  previousDocumentId: string | null;
  reloadOnSuperseded: boolean;
  result: {
    readonly historyRestoreState?: DurableHistory | undefined;
    readonly pullContinuationSuperseded?: true | undefined;
    readonly record: DurableDocumentRecord;
    readonly syncIdentitySuperseded?: true | undefined;
  };
  state: DocumentStoreState;
}): DocumentMutationSettlement {
  const { previousDocumentId, result, state } = input;
  const superseded = Boolean(
    result.syncIdentitySuperseded || result.pullContinuationSuperseded,
  );
  if (superseded && input.reloadOnSuperseded) {
    const flushEffects = installSupersededDocumentReload({
      durableRecord: result.record,
      historyRestoreState: result.historyRestoreState,
      previousDocumentId,
      registerIdentityChange: true,
      state,
    });
    return { flushEffects, kind: "reloaded" };
  }
  state.record = result.record;
  state.pullContinuation = result.record.pullContinuation ?? null;
  if (result.pullContinuationSuperseded) {
    state.pendingBaseVersion =
      result.record.pendingBaseVersion ?? result.record.snapshotEndVersion;
  }
  const identityChanged = previousDocumentId !== result.record.documentId;
  return {
    flushEffects: () => {
      if (
        identityChanged &&
        state.record?.documentId === result.record.documentId
      ) {
        state.effects.registerDocumentIdentity(
          state.runtime.state.domainScope,
          result.record.id,
          result.record.documentId,
        );
      }
    },
    kind: "settled",
  };
}

function installSupersededDocumentReload(input: {
  durableRecord: DurableDocumentRecord;
  historyRestoreState: DurableHistory | undefined;
  previousDocumentId: string | null;
  registerIdentityChange: boolean;
  state: DocumentStoreState;
}): () => void {
  if (input.historyRestoreState === undefined) {
    throw new Error("Superseded document state omitted its durable history");
  }
  const replacementDoc = createFreshPeerStoredDocument();
  let installed = false;
  try {
    importDurableDocumentHistory(replacementDoc, input.historyRestoreState);
    const flushEffects = installDurableDocumentReload({
      durableRecord: input.durableRecord,
      previousDocumentId: input.previousDocumentId,
      preserveQueuedWritesWhenIdentityMatches: true,
      registerIdentityChange: input.registerIdentityChange,
      replacementDoc,
      state: input.state,
    });
    installed = true;
    return flushEffects;
  } finally {
    if (!installed && input.state.doc !== replacementDoc) {
      replacementDoc.free();
    }
  }
}

function installReloadedDurableDocument(input: {
  durableRecord: DurableDocumentRecord;
  expectedGeneration: DocumentStoreSyncGeneration;
  historyRestoreState: DurableHistory;
  preserveQueuedWritesWhenIdentityMatches: boolean;
  sameIdentitySnapshot?: Uint8Array | undefined;
  state: DocumentStoreState;
}): (() => void) | null {
  const { durableRecord, expectedGeneration, state } = input;
  const replacementDoc = createFreshPeerStoredDocument();
  let installed = false;
  try {
    const canRestoreCapturedSnapshot = Boolean(
      input.sameIdentitySnapshot &&
        (state.record?.documentId ?? null) === durableRecord.documentId,
    );
    if (canRestoreCapturedSnapshot && input.sameIdentitySnapshot) {
      importSnapshot(replacementDoc, input.sameIdentitySnapshot);
    }
    // The captured snapshot removes the failed in-memory mutation, but it
    // cannot replace the durable source of truth: another pane may have
    // advanced history and the record frontier while attachment staging was
    // in flight. Merge the latest checkpoint and tail in both paths before
    // installing that record/frontier beside the rebuilt CRDT.
    importDurableDocumentHistory(replacementDoc, input.historyRestoreState);
    if (!isDocumentStoreSyncGenerationCurrent(state, expectedGeneration)) {
      return null;
    }

    const flushEffects = installDurableDocumentReload({
      durableRecord,
      preserveQueuedWritesWhenIdentityMatches:
        input.preserveQueuedWritesWhenIdentityMatches,
      replacementDoc,
      retainsLiveDocEdits: canRestoreCapturedSnapshot,
      state,
    });
    installed = true;
    return flushEffects;
  } finally {
    if (!installed && state.doc !== replacementDoc) replacementDoc.free();
  }
}

export async function reloadDocumentFromDurableHistory(input: {
  expectedGeneration: DocumentStoreSyncGeneration;
  preserveQueuedWritesWhenIdentityMatches: boolean;
  sameIdentitySnapshot?: Uint8Array | undefined;
  state: DocumentStoreState;
}): Promise<boolean> {
  const { expectedGeneration, state } = input;
  if (!isDocumentStoreSyncGenerationCurrent(state, expectedGeneration)) {
    return false;
  }

  const flushEffects = await retryWhileDatabaseBusy(
    () =>
      runSerializedSqlMutation(
        state.runtime.infra.execSql,
        async (lockedExecSql) => {
          if (
            !isDocumentStoreSyncGenerationCurrent(state, expectedGeneration)
          ) {
            return null;
          }
          const { document: durableRecord, historyRestoreState } =
            await state.persistence.loadDocumentWithHistoryRestoreState(
              lockedExecSql,
              state.localId,
            );
          if (!durableRecord) {
            markDocumentStoreRemoved(state);
            return null;
          }
          return installReloadedDurableDocument({
            durableRecord,
            expectedGeneration,
            historyRestoreState,
            preserveQueuedWritesWhenIdentityMatches:
              input.preserveQueuedWritesWhenIdentityMatches,
            sameIdentitySnapshot: input.sameIdentitySnapshot,
            state,
          });
        },
      ),
    {
      isCurrent: () =>
        isDocumentStoreSyncGenerationCurrent(state, expectedGeneration),
      onBusy: () => {
        noteDocumentStoreWrite(
          state,
          "Documents: durable history reload delayed behind another tab's database transaction",
        );
      },
    },
  );
  if (!flushEffects) return false;
  flushEffects();
  return true;
}
