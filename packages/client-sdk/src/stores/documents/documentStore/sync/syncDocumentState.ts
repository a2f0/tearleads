import type {
  DocumentRecord,
  DocumentSyncLoroWindow,
  PendingUpdateRecord,
} from "../../../../workflows/documents";
import type { PrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import { requestDocumentStoreSync } from "../../registry";
import { listPendingUpdates } from "../persistence";
import type {
  DocumentState,
  DocumentStoreState,
  DocumentSyncAttempt,
  EncapsulationKeyPair,
} from "../state";
import {
  findOwedListingReadBeforePull,
  settleOwedListingReadAfterCompletedPull,
} from "./listingCoverage";
import { logRevalidationUnavailable as logUnavailable } from "./remoteRevalidationTelemetry";
import {
  cleanupPreRegisteredUpdateIdsOnFailure,
  discardPreRegisteredUpdateIds,
  preRegisterMaterializedDocumentSyncUpdateIds,
} from "./syncAcceptedUpdateIds";
import { finalizeDocumentSync } from "./syncFinalize";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreRemoteSyncBlocked,
  isDocumentStoreSyncGenerationCurrent,
} from "./syncGeneration";
import { prepareDocumentOutgoingCoverage } from "./syncOutgoingCoverage";
import { mergeQueuedDocumentUpdates } from "./syncQueueMerge";
import { requestRemoteDocumentSync } from "./syncRequest";
import {
  ensureSeededRemoteDocument,
  remoteCreateGate,
} from "./syncSeededCreate";
import { shouldSkipCleanScheduledDocumentSync } from "./syncShared";

/**
 * The document-state step of a scheduled sync pass: create the remote
 * document if needed, send the queued updates with a pull, and finalize the
 * response, reading the page in the pass's Loro read window.
 */

async function requestOutgoingDocumentBatch(input: {
  readonly currentDoc: DocumentState;
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly generation: DocumentStoreSyncGeneration;
  readonly loroWindow: DocumentSyncLoroWindow;
  readonly pendingUpdates: PendingUpdateRecord[];
  readonly policyOperation: PrincipalPolicyOperation;
  readonly record: DocumentRecord;
  readonly state: DocumentStoreState;
}): Promise<{
  sentUpdateIds: string[];
  syncAttempt: DocumentSyncAttempt | null;
}> {
  const { planningUpdates, queuedUpdateCount } = prepareDocumentStoreSyncQueue(
    input.pendingUpdates,
  );
  const sentUpdateIds: string[] = [];
  const syncAttempt = await cleanupPreRegisteredUpdateIdsOnFailure(
    input.state,
    sentUpdateIds,
    () =>
      requestRemoteDocumentSync({
        currentDoc: input.currentDoc,
        currentRecord: input.record,
        encapsulationKeyPair: input.encapsulationKeyPair,
        generation: input.generation,
        loroWindow: input.loroWindow,
        onOutgoingUpdatesMaterialized: (updateIds) =>
          preRegisterMaterializedDocumentSyncUpdateIds(
            input.state,
            sentUpdateIds,
            updateIds,
          ),
        pendingUpdates: planningUpdates,
        policyOperation: input.policyOperation,
        queuedUpdateCount,
        state: input.state,
        unavailableWriterLogMessage:
          "Documents: skipped sync because the writer context is unavailable.",
      }),
  );
  return { sentUpdateIds, syncAttempt };
}

/**
 * Keep the full durable queue visible to stale-heal planning.
 * The workflow planner owns the final count and byte bounds, and the exact
 * materialized batch is pre-registered immediately before each submit.
 */
export function prepareDocumentStoreSyncQueue(
  pendingUpdates: PendingUpdateRecord[],
): {
  planningUpdates: PendingUpdateRecord[];
  queuedUpdateCount: number;
} {
  return {
    planningUpdates: pendingUpdates,
    queuedUpdateCount: pendingUpdates.length,
  };
}

async function prepareOutgoingQueueForSync(input: {
  readonly currentDoc: DocumentState;
  readonly generation: DocumentStoreSyncGeneration;
  readonly pendingUpdates: PendingUpdateRecord[];
  readonly state: DocumentStoreState;
}): Promise<{
  readonly pendingUpdates: PendingUpdateRecord[];
  readonly record: DocumentRecord;
} | null> {
  const preparedCoverage = await prepareDocumentOutgoingCoverage(input);
  if (!preparedCoverage) return null;
  const pendingUpdates = await mergeQueuedDocumentUpdates({
    currentDoc: input.currentDoc,
    generation: input.generation,
    pendingUpdates: preparedCoverage.pendingUpdates,
    state: input.state,
  });
  return isDocumentStoreSyncGenerationCurrent(input.state, input.generation)
    ? { pendingUpdates, record: preparedCoverage.record }
    : null;
}
/** Another pass picks up whatever this stale one could not finish. */
function requestSyncAgain(
  state: DocumentStoreState,
  fallback: DocumentRecord,
): DocumentRecord {
  requestDocumentStoreSync(state);
  return state.record ?? fallback;
}

/**
 * Sends the queued updates with a pull and finalizes the response. The read a
 * listing owes the document is read before the request and settled after a
 * pull that reached its bound.
 */
async function pullAndFinalizeDocumentSync(input: {
  readonly consumedRemoteUpdateSignalSeq: number;
  readonly currentDoc: DocumentState;
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly generation: DocumentStoreSyncGeneration;
  readonly loroWindow: DocumentSyncLoroWindow;
  readonly pendingUpdates: PendingUpdateRecord[];
  readonly policyOperation: PrincipalPolicyOperation;
  readonly record: DocumentRecord;
  readonly state: DocumentStoreState;
  readonly wasRemoteProbe: boolean;
}): Promise<DocumentRecord> {
  const { currentDoc, generation, state, wasRemoteProbe } = input;
  const nextRemoteRecord = input.record;
  const remoteDocumentId = nextRemoteRecord.documentId;
  if (remoteDocumentId === null) return nextRemoteRecord;
  // The read a listing owes this document, seen before the request: the
  // completed pull settles only that request, and a newer one survives.
  const owedListingRead = await findOwedListingReadBeforePull(
    state,
    generation,
    { documentId: remoteDocumentId, remoteProbe: wasRemoteProbe },
  );
  if (!isDocumentStoreSyncGenerationCurrent(state, generation))
    return requestSyncAgain(state, nextRemoteRecord);

  // Pre-register the IDs we are about to send so the author's OWN
  // `document_update_created` echo (fanned back over realtime) is classified as
  // self-authored and never re-arms a redundant sync. Registering BEFORE the
  // network await closes the race where the echo lands before
  // finalizeDocumentSync records the accepted IDs — the gap that turned every
  // fast keystroke into an extra self-triggered sync.
  const { sentUpdateIds, syncAttempt } = await requestOutgoingDocumentBatch({
    currentDoc,
    encapsulationKeyPair: input.encapsulationKeyPair,
    generation,
    loroWindow: input.loroWindow,
    pendingUpdates: input.pendingUpdates,
    policyOperation: input.policyOperation,
    record: nextRemoteRecord,
    state,
  });
  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) {
    discardPreRegisteredUpdateIds(state, sentUpdateIds);
    requestDocumentStoreSync(state);
    return state.record ?? nextRemoteRecord;
  }
  if (!syncAttempt) {
    discardPreRegisteredUpdateIds(state, sentUpdateIds);
    logUnavailable(state, wasRemoteProbe);
    return nextRemoteRecord;
  }

  const finalRecord = await cleanupPreRegisteredUpdateIdsOnFailure(
    state,
    sentUpdateIds,
    () =>
      finalizeDocumentSync(
        state,
        currentDoc,
        nextRemoteRecord,
        syncAttempt,
        input.consumedRemoteUpdateSignalSeq,
        generation,
        sentUpdateIds,
        wasRemoteProbe,
      ),
  );
  // A pull that reached its bound may have paid the read a listing owed. The
  // debt settles against the cursor now on disk, whatever this pass saved.
  await settleOwedListingReadAfterCompletedPull(state, generation, {
    frontier: finalRecord.snapshotEndVersion,
    owed: owedListingRead,
    pull: syncAttempt.synced,
  });
  return finalRecord;
}

async function ensurePreparedRemoteDocument(input: {
  readonly consumedRemoteUpdateSignalSeq: number;
  readonly currentDoc: DocumentState;
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly generation: DocumentStoreSyncGeneration;
  readonly nextRecord: DocumentRecord;
  readonly pendingUpdates: PendingUpdateRecord[];
  readonly policyOperation: PrincipalPolicyOperation;
  readonly state: DocumentStoreState;
}): Promise<
  | { readonly kind: "done"; readonly record: DocumentRecord }
  | {
      readonly kind: "ready";
      readonly pendingUpdates: PendingUpdateRecord[];
      readonly record: DocumentRecord;
    }
> {
  const { currentDoc, generation, state } = input;
  const planningRecord = input.nextRecord;
  let pendingUpdates = input.pendingUpdates;
  if (!planningRecord.documentId && pendingUpdates.length >= 2) {
    pendingUpdates = await mergeQueuedDocumentUpdates({
      currentDoc,
      generation,
      pendingUpdates,
      state,
    });
    if (!isDocumentStoreSyncGenerationCurrent(state, generation)) {
      return {
        kind: "done",
        record: requestSyncAgain(state, planningRecord),
      };
    }
  }
  const created = await ensureSeededRemoteDocument({
    ...input,
    nextRecord: planningRecord,
    pendingUpdates,
  });
  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) {
    return { kind: "done", record: requestSyncAgain(state, planningRecord) };
  }
  if (!created.record?.documentId) {
    return { kind: "done", record: planningRecord };
  }
  return {
    kind: "ready",
    pendingUpdates: created.pendingUpdates,
    record: created.record,
  };
}

export async function syncDocumentState(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  nextRecord: DocumentRecord,
  encapsulationKeyPair: EncapsulationKeyPair | null,
  generation: DocumentStoreSyncGeneration,
  policyOperation: PrincipalPolicyOperation,
  loroWindow: DocumentSyncLoroWindow,
): Promise<DocumentRecord> {
  const consumedRemoteUpdateSignalSeq = state.remoteUpdateSignalSeq;
  const wasRemoteProbe = state.remoteUpdatePending;
  const wasRemoteSyncBlocked = isDocumentStoreRemoteSyncBlocked(state);
  let pendingUpdates: PendingUpdateRecord[] = await listPendingUpdates(state);
  if (!isDocumentStoreSyncGenerationCurrent(state, generation))
    return requestSyncAgain(state, nextRecord);
  if (pendingUpdates.length === 0) {
    if (isDocumentStoreRemoteSyncBlocked(state)) {
      return nextRecord;
    }
    if (wasRemoteSyncBlocked) {
      return requestSyncAgain(state, nextRecord);
    }
  }
  const createGate = await remoteCreateGate(state, nextRecord, generation);
  if (createGate === "stale" || createGate === "busy")
    return requestSyncAgain(state, nextRecord);
  if (createGate === "defer") return nextRecord;
  const ensured = await ensurePreparedRemoteDocument({
    consumedRemoteUpdateSignalSeq,
    currentDoc,
    encapsulationKeyPair,
    generation,
    nextRecord,
    pendingUpdates,
    policyOperation,
    state,
  });
  if (ensured.kind === "done") return ensured.record;
  let nextRemoteRecord = ensured.record;
  pendingUpdates = ensured.pendingUpdates;

  const preparedAfterCreate = await prepareOutgoingQueueForSync({
    currentDoc,
    generation,
    pendingUpdates,
    state,
  });
  if (!preparedAfterCreate) return requestSyncAgain(state, nextRemoteRecord);
  nextRemoteRecord = preparedAfterCreate.record;
  pendingUpdates = preparedAfterCreate.pendingUpdates;

  if (
    shouldSkipCleanScheduledDocumentSync({
      currentRecord: nextRemoteRecord,
      pendingUpdates,
      state,
    })
  ) {
    return nextRemoteRecord;
  }

  return pullAndFinalizeDocumentSync({
    consumedRemoteUpdateSignalSeq,
    currentDoc,
    encapsulationKeyPair,
    generation,
    loroWindow,
    pendingUpdates,
    policyOperation,
    record: nextRemoteRecord,
    state,
    wasRemoteProbe,
  });
}
