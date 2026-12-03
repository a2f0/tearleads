import { bytesToBase64 } from "@tearleads/encoding";
import {
  emptyVersionVector,
  encodeVersionVector,
  getImportBlobMetadata,
  LoroReusedOperationIdError,
  mergeVersionVectors,
} from "@tearleads/loro";
import { readPullContinuation } from "../../../../data/documents/shared/sync/syncPagination";
import {
  closeDocumentSyncLoroWindowInTransaction,
  DOCUMENTS_APP_KIND,
  type DocumentRecord,
  type DocumentSyncVerdictOutcome,
  documentSyncCommittedVersions,
  noteDocumentSyncLoroWorkFailed,
  recordDocumentSyncVerdicts,
  reportDocumentSyncVoids,
  settleDocumentSyncLoroWindow,
  settleOutgoingPassAndDecideReArm,
  shouldClearDocumentSyncFailureAfterPass,
} from "../../../../workflows/documents";
import { requestDocumentStoreSync } from "../../registry";
import { hydrateAttachmentBlobs } from "../attachments/attachmentHydration";
import { chainIdentityWrite } from "../identityWriteChain";
import { publishPersistedDocument, saveDocumentRecord } from "../persistence";
import type {
  DocumentState,
  DocumentStoreState,
  DocumentSyncAttempt,
  SaveDocumentRecordOptions,
} from "../state";
import { installDocumentWriterProjection } from "../writerProjectionGeneration";
import { noteDocumentDownloadDrained } from "./downloadCompletion";
import { applyingPage } from "./ownPeerPage";
import { settleDocumentStoreQueuedWriteDeferralAfterSync } from "./queuedWriteDeferral";
import { logRevalidationApplied as logApplied } from "./remoteRevalidationTelemetry";
import { noteDocumentPullCompleted } from "./replacedBindingSightings";
import {
  discardPreRegisteredUpdateIds,
  discardUnacceptedPreRegisteredUpdateIds,
} from "./syncAcceptedUpdateIds";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationCurrent,
} from "./syncGeneration";
import { clearConsumedRemoteUpdateSignal } from "./syncRemoteSignals";
import {
  applyIncomingSyncedUpdates,
  documentSyncContextMatches,
  importSyncedDocumentUpdates,
} from "./syncUpdateImport";
import { extendDocumentVersionCoverage } from "./versionCoverage";

function documentWriterProjectionMatchesSyncResponse(
  writerProjection: NonNullable<
    DocumentSyncAttempt["synced"]["writerProjection"]
  >,
  synced: DocumentSyncAttempt["synced"],
): boolean {
  return (
    writerProjection.contentKeyBundle.contentKeyEpoch ===
      synced.plan.sourceContentKeyBundle.contentKeyEpoch &&
    writerProjection.contentKeyBundle.linkSetManifestHash ===
      synced.plan.sourceContentKeyBundle.linkSetManifestHash &&
    writerProjection.contentKeyBundle.targetHash ===
      synced.plan.sourceContentKeyBundle.targetHash &&
    writerProjection.documentKekTargets.linkSetManifestHash ===
      synced.plan.documentKekTargets.linkSetManifestHash &&
    writerProjection.documentKekTargets.documentKeyTargetHash ===
      synced.plan.documentKekTargets.documentKeyTargetHash
  );
}

function resolveSyncedDocumentWriterProjection(
  state: DocumentStoreState,
  synced: DocumentSyncAttempt["synced"],
) {
  const writerProjection =
    synced.writerProjection ??
    (state.writerProjection?.documentId === synced.plan.documentId
      ? state.writerProjection
      : null);
  return writerProjection &&
    documentWriterProjectionMatchesSyncResponse(writerProjection, synced)
    ? writerProjection
    : null;
}

/**
 * Durable-history tail: append pulled updates BEFORE the record persist so
 * the tail stays a superset of what the snapshot covers (duplicates are
 * idempotent by op identity; a crash between the writes can only leave the
 * safe superset).
 */
function pulledHistoryUpdates(synced: DocumentSyncAttempt["synced"]): string[] {
  return synced.decryptedUpdates.map((update) =>
    bytesToBase64(update.updateData),
  );
}

/**
 * The frontier a finalize persist may publish: the stored frontier advanced
 * by exactly the pulled updates just appended to the durable tail — never the
 * live document's version, which can transiently include an in-flight local
 * edit whose durable row has not landed yet.
 */
function coveredSyncFrontier(
  state: DocumentStoreState,
  currentRecord: DocumentRecord,
  synced: DocumentSyncAttempt["synced"],
): { snapshotEndVersion: string } | Record<string, never> {
  const liveFrontier = (state.record ?? currentRecord).snapshotEndVersion;
  if (synced.decryptedUpdates.length === 0) {
    // A completed empty pull distinguishes a real blank note from discovery.
    // An intermediate page cannot establish that no content exists yet.
    return liveFrontier === "" &&
      !synced.hasIncompletePull &&
      !synced.hasHeldPull
      ? { snapshotEndVersion: emptyVersionVector() }
      : {};
  }
  return {
    snapshotEndVersion: mergeVersionVectors([
      ...(liveFrontier.length > 0 ? [liveFrontier] : []),
      ...synced.decryptedUpdates.map(
        (update) =>
          getImportBlobMetadata(update.updateData).partialEndVersionVector,
      ),
    ]),
  };
}

function documentSyncSaveOptions(
  syncAttempt: DocumentSyncAttempt,
  importedDoc: DocumentState,
): SaveDocumentRecordOptions {
  return {
    acceptedPendingUpdateIds: syncAttempt.synced.settledPendingUpdateIds,
    clearSyncFailure: shouldClearDocumentSyncFailureAfterPass(
      syncAttempt.synced,
      syncAttempt.outgoingUpdateCount,
      syncAttempt.writesDeferred === true,
    ),
    // What this response showed the server to hold (spans + causal deps).
    committedVersions: documentSyncCommittedVersions(
      syncAttempt.synced,
      importedDoc,
    ),
    expectedSyncState: {
      pullContinuation: syncAttempt.consumedPullContinuation,
      record: syncAttempt.requestRecord,
    },
    historyUpdateOrigin: "remote",
    historyUpdates: pulledHistoryUpdates(syncAttempt.synced),
    preserveSnapshotStructuredFields: true,
    preserveSnapshotText: true,
  };
}

/**
 * Ends a page whose import or save threw. Loro work on the imported state
 * runs on through the version vector and the save's snapshot: a throw before
 * the commit ends the page uncleanly. When that throw is Loro refusing a
 * reused id, an edit wrote other operations at ids the page carries before
 * the page could be applied. Nothing was saved, so the pass stays unapplied
 * (null): the next one judges the page against that edit and voids what
 * collides. Every other failure is thrown.
 */
function unappliedPageOrThrow(
  state: DocumentStoreState,
  error: unknown,
  committed: boolean,
  syncAttempt: DocumentSyncAttempt,
): null {
  if (committed) throw error;
  noteDocumentSyncLoroWorkFailed(syncAttempt.loroWindow);
  if (!(error instanceof LoroReusedOperationIdError)) throw error;
  state.runtime.util.log(
    `Documents: left a sync page for ${state.localId} unapplied because an edit wrote at operation ids it carries (${error.counter}@${error.peerId}).`,
  );
  return null;
}

async function persistSyncedDocument(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  currentRecord: DocumentRecord,
  syncAttempt: DocumentSyncAttempt,
  generation: DocumentStoreSyncGeneration,
) {
  const { synced } = syncAttempt;
  const updates = synced.decryptedUpdates;
  const candidate = currentDoc.fork();
  const previousDocumentId = state.record?.documentId ?? null;
  const isCurrent = () =>
    isDocumentStoreSyncGenerationCurrent(state, generation);
  const scope = { appKind: DOCUMENTS_APP_KIND, localId: state.localId };
  // Written by the save's commit side effect, so only a committed save has
  // one; a retried transaction overwrites an attempt that rolled back.
  let recordedVerdicts: DocumentSyncVerdictOutcome | undefined;
  let committed = false;
  try {
    importSyncedDocumentUpdates(candidate, updates);
    const options = documentSyncSaveOptions(syncAttempt, candidate);
    if (state.pendingBaseVersion === null) {
      throw new Error("Document sync requires an initialized pending base");
    }
    const persisted = await saveDocumentRecord(
      state,
      candidate,
      {
        ...synced.persistedState,
        lastCommitLsn:
          synced.response.commitLsn ?? currentRecord.lastCommitLsn ?? null,
        pullContinuation: readPullContinuation(
          synced.response,
          synced.baselineGroupRun,
        ),
        ...coveredSyncFrontier(state, currentRecord, synced),
      },
      {
        ...options,
        pendingBaseVersionOverride: extendDocumentVersionCoverage({
          baseVersion: state.pendingBaseVersion,
          documentVersion: encodeVersionVector(candidate),
          spans: updates,
        }),
      },
      generation,
      async (transactionExecSql) => {
        recordedVerdicts = await recordDocumentSyncVerdicts(
          transactionExecSql,
          { scope, synced },
        );
        // The page's Loro reads are over and saved: its window closes.
        await closeDocumentSyncLoroWindowInTransaction(transactionExecSql, {
          documentId: synced.plan.documentId,
          scope,
          synced,
          window: syncAttempt.loroWindow,
        });
      },
    );
    const verdicts = recordedVerdicts;
    committed = Boolean(persisted) && verdicts !== undefined;
    if (persisted && verdicts && isCurrent()) {
      // After the save committed: report each void first recorded here.
      reportDocumentSyncVoids(state.runtime.util.logError, synced, verdicts);
    }
    // Publish a remote edit only once its history and continuation commit.
    if (
      persisted &&
      isCurrent() &&
      !persisted.pullContinuationSuperseded &&
      !persisted.syncIdentitySuperseded
    ) {
      applyIncomingSyncedUpdates(
        state,
        currentDoc,
        persisted.record,
        syncAttempt,
        generation,
      );
    }
    return await publishPersistedDocument(
      state,
      currentDoc,
      persisted,
      previousDocumentId,
      options,
      isCurrent,
    );
  } catch (error) {
    return unappliedPageOrThrow(state, error, committed, syncAttempt);
  } finally {
    candidate.free();
    await settleUnsavedLoroWindow(
      syncAttempt,
      committed ? generation.execSql : null,
    );
  }
}

/**
 * Settles the read window the request read in, once its save is over or
 * before the pass goes on to other work without one: a death after that
 * says nothing about the page's updates.
 */
async function settleUnsavedLoroWindow(
  syncAttempt: DocumentSyncAttempt,
  committedTo: DocumentStoreSyncGeneration["execSql"] | null = null,
): Promise<void> {
  await settleDocumentSyncLoroWindow(syncAttempt.loroWindow, committedTo);
}

export function shouldReArmDocumentSync(
  state: DocumentStoreState,
  syncAttempt: Pick<
    DocumentSyncAttempt,
    "outgoingUpdateCount" | "synced" | "writesDeferred"
  >,
): boolean {
  const { synced } = syncAttempt;
  const shouldReArmOutgoing = settleOutgoingPassAndDecideReArm(state, {
    exhaustedPendingUpdateCount: synced.exhaustedPendingUpdateCount,
    outgoingUpdateCount: syncAttempt.writesDeferred
      ? 0
      : syncAttempt.outgoingUpdateCount,
    rekeyedUpdateCount: synced.rekeyedPendingUpdateIds.length,
    settledUpdateCount: synced.settledPendingUpdateIds.length,
    acceptedRecoveryBaseline: synced.acceptedRecoveryBaseline,
  });
  return (
    synced.hasDeferredPendingUpdates ||
    synced.hasIncompletePull ||
    shouldReArmOutgoing
  );
}

/**
 * Saves a pass's response and applies it to the live document, on the
 * identity-write chain: `synced.persistedState` carries this pass's
 * documentId, so it would clobber a relink that landed mid-pass. If the
 * identity moved, the response describes the OLD document: skip every
 * response-derived in-memory mutation and let the new identity's own sync
 * pass take over.
 */
function persistPassResponse(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  currentRecord: DocumentRecord,
  syncAttempt: DocumentSyncAttempt,
  generation: DocumentStoreSyncGeneration,
): Promise<{ record: DocumentRecord; responseApplied: boolean }> {
  const { synced } = syncAttempt;
  return chainIdentityWrite(state, async () => {
    const liveRecord = state.record;
    if (
      !isDocumentStoreSyncGenerationCurrent(state, generation) ||
      !documentSyncContextMatches(
        liveRecord,
        currentRecord,
        synced.plan.documentId,
      )
    ) {
      return { record: liveRecord ?? currentRecord, responseApplied: false };
    }

    installDocumentWriterProjection(
      state,
      resolveSyncedDocumentWriterProjection(state, synced),
      syncAttempt.writerProjectionGeneration,
    );
    const persisted = await persistSyncedDocument(
      state,
      currentDoc,
      currentRecord,
      syncAttempt,
      generation,
    );
    if (
      !persisted ||
      !isDocumentStoreSyncGenerationCurrent(state, generation)
    ) {
      return { record: state.record ?? currentRecord, responseApplied: false };
    }

    state.pullContinuation = persisted.record.pullContinuation ?? null;
    if (persisted.pullContinuationSuperseded) {
      state.writerProjection = null;
    }
    // A CAS loss means neither this response's acknowledgements nor its
    // continuation were committed. Keep the pass unapplied so its signals and
    // accepted-id registrations cannot be cleared without a follow-up.
    return {
      record: persisted.record,
      responseApplied: !persisted.pullContinuationSuperseded,
    };
  });
}

/**
 * Completes the signal a drained pull consumed. A bounded pull request owns
 * the whole page chain: completing the signal on an intermediate page would
 * let a failed or null continuation pass report the original request as
 * successful though the server frontier was never drained. A held pull has
 * not applied the update it stopped at, so the signal it consumed stays
 * pending for the next scheduled pull to judge it again.
 */
function noteDrainedPull(
  state: DocumentStoreState,
  syncAttempt: DocumentSyncAttempt,
  consumedRemoteUpdateSignalSeq: number,
  storedRecord: DocumentRecord,
): void {
  const { synced } = syncAttempt;
  if (synced.hasIncompletePull || synced.hasHeldPull) return;
  clearConsumedRemoteUpdateSignal(state, consumedRemoteUpdateSignalSeq);
  // The server's updates are applied and drained: a binding the detach
  // pass sighted before this pull no longer awaits its content update.
  noteDocumentPullCompleted(state);
  noteDocumentDownloadDrained({
    requestRecord: syncAttempt.requestRecord,
    requestedPage: syncAttempt.consumedPullContinuation !== null,
    state,
    storedRecord,
  });
}

export async function finalizeDocumentSync(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  currentRecord: DocumentRecord,
  syncAttempt: DocumentSyncAttempt,
  consumedRemoteUpdateSignalSeq: number,
  generation: DocumentStoreSyncGeneration,
  sentUpdateIds: readonly string[],
  wasRemoteProbe: boolean,
): Promise<DocumentRecord> {
  const { synced } = syncAttempt;
  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) {
    await settleUnsavedLoroWindow(syncAttempt);
    discardPreRegisteredUpdateIds(state, sentUpdateIds);
    requestDocumentStoreSync(state);
    return state.record ?? currentRecord;
  }

  // The sent IDs were pre-registered as self-authored before the network call
  // so the realtime echo can never beat us. Reconcile against what the server
  // actually accepted: an ID we sent but the server did not accept will never
  // be echoed, so drop it to keep locallyAcceptedUpdateIds from leaking.
  // Accepted IDs (a subset of what we sent) stay registered until their echo
  // consumes them.
  discardUnacceptedPreRegisteredUpdateIds(
    state,
    sentUpdateIds,
    synced.response.acceptedOutgoingUpdateIds,
  );
  const { record: nextRecord, responseApplied } = await applyingPage(
    state,
    currentDoc,
    synced.decryptedUpdates,
    () =>
      persistPassResponse(
        state,
        currentDoc,
        currentRecord,
        syncAttempt,
        generation,
      ),
  );
  // A save settled its window; an exit before the save settles it here.
  await settleUnsavedLoroWindow(syncAttempt);
  if (!responseApplied) {
    discardPreRegisteredUpdateIds(state, sentUpdateIds);
    requestDocumentStoreSync(state);
    return nextRecord;
  }

  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) {
    discardPreRegisteredUpdateIds(state, sentUpdateIds);
    requestDocumentStoreSync(state);
    return state.record ?? nextRecord;
  }

  noteDrainedPull(
    state,
    syncAttempt,
    consumedRemoteUpdateSignalSeq,
    nextRecord,
  );

  if (
    settleDocumentStoreQueuedWriteDeferralAfterSync({
      acceptedRecoveryBaseline: synced.acceptedRecoveryBaseline,
      outgoingUpdateCount: syncAttempt.outgoingUpdateCount,
      pullComplete: !synced.hasIncompletePull && !synced.hasHeldPull,
      pullPage: synced.response.pullPage,
      settledPendingUpdateCount: synced.settledPendingUpdateIds.length,
      state,
      writesDeferred: syncAttempt.writesDeferred,
    }) ||
    shouldReArmDocumentSync(state, syncAttempt)
  ) {
    requestDocumentStoreSync(state);
  }

  await hydrateAttachmentBlobs(
    state,
    currentDoc,
    nextRecord,
    syncAttempt.policyOperation,
    generation,
  );
  logApplied(state, currentDoc, synced.decryptedUpdates.length, wasRemoteProbe);
  return nextRecord;
}
