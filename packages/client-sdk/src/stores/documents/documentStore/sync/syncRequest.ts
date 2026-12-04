import {
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { isRejectedDecodedProjection } from "@tearleads/validators/response";
import { recordHealRefused } from "../../../../data/documents/shared/sync/healCatchUp";
import {
  claimThenReadDocumentSyncPageLimit,
  createDocumentWriterPublicKeyResolver,
  DOCUMENTS_APP_KIND,
  type DocumentRecord,
  type DocumentSyncLoroWindow,
  deletePersistedDocument,
  type ExecSql,
  type IncomingDocumentSyncUpdateValidator,
  judgeDocumentSyncImports,
  type PendingUpdateRecord,
  RemoteDocumentService,
  readProcessedCursorForSync,
  resolveDocumentCreateAuthor,
} from "../../../../workflows/documents";
import type { PrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../../../workflows/shared/runtimeInput";
import { requestDocumentStoreSync } from "../../registry";
import { parkForAncestorRepair } from "../ancestorRepairPark";
import { chainIdentityWrite } from "../identityWriteChain";
import { runDocumentOrphanMaintenance } from "../orphanMaintenance";
import {
  type DocumentState,
  type DocumentStoreState,
  type DocumentSyncAttempt,
  type EncapsulationKeyPair,
  markDocumentStoreRemoved,
} from "../state";
import { documentStorePeerRebaser } from "./peerRebase";
import { invalidateDocumentStorePullContinuation } from "./pullContinuationInvalidation";
import { shouldDeferDocumentStoreQueuedWrites } from "./queuedWriteDeferral";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationCurrent,
} from "./syncGeneration";
import {
  documentIncomingUpdateIsolationFailureHandler,
  documentRevalidationFailureHandler,
  documentTerminalSubmitFailureHandler,
} from "./syncShared";
import { documentSyncContextMatches } from "./syncUpdateImport";

/**
 * Destroying queued local edits here is settled policy, not an oversight
 * (docs/sync/edge-cases.md row 1): deletion is a privacy operation, so an
 * authoritative remote delete removes the document and its unsynced edits
 * everywhere with no preservation copy. Quarantine/export were rejected —
 * they retain or re-upload content the user deliberately destroyed.
 */
export async function deleteUpstreamDeletedDocument(
  state: DocumentStoreState,
  generation: DocumentStoreSyncGeneration,
  requestRecord: DocumentRecord,
  remoteDocumentId: string,
  commitPurgeProof?: (transactionExecSql: ExecSql) => Promise<void>,
) {
  await chainIdentityWrite(state, async () => {
    if (
      !isDocumentStoreSyncGenerationCurrent(state, generation) ||
      !documentSyncContextMatches(state.record, requestRecord, remoteDocumentId)
    ) {
      return;
    }

    const canDeleteCapturedDocument = () =>
      isDocumentStoreSyncGenerationCurrent(state, generation) &&
      documentSyncContextMatches(state.record, requestRecord, remoteDocumentId);
    let removedInMutation = false;
    const deletionStarted = await deletePersistedDocument({
      beforeDeleteInTransaction: commitPurgeProof,
      canStartDurableMutation: canDeleteCapturedDocument,
      deleteDocumentPlacements: state.runtime.deleteDocumentPlacements,
      documentProjectors: state.runtime.infra.documentProjectors,
      execSql: generation.execSql,
      expectedRecord: requestRecord,
      localId: requestRecord.id,
      // Invalidate the store generation INSIDE the deletion mutation: a
      // terminal failure handler queued behind it then observes the stale
      // generation and cannot resurrect a failure row the deletes removed.
      onDeletedInMutation: () => {
        if (canDeleteCapturedDocument()) {
          markDocumentStoreRemoved(state);
          removedInMutation = true;
        }
      },
      persistence: state.persistence,
    });
    if (!deletionStarted || !removedInMutation) {
      return;
    }
    void runDocumentOrphanMaintenance(state);
    state.runtime.util.log(
      `Documents: removed local document ${state.localId} after remote deletion.`,
    );
  });
}

function createDocumentSyncAttempt(input: {
  currentRecord: DocumentRecord;
  loroWindow: DocumentSyncLoroWindow;
  outgoingUpdateCount: number;
  policyOperation: PrincipalPolicyOperation;
  requestedPullContinuation: DocumentStoreState["pullContinuation"];
  synced: DocumentSyncAttempt["synced"];
  writesDeferred?: boolean | undefined;
  writerProjectionGeneration: number;
}): DocumentSyncAttempt {
  return {
    consumedPullContinuation:
      input.synced.plan.request.pullCursor === undefined
        ? null
        : input.requestedPullContinuation,
    loroWindow: input.loroWindow,
    outgoingUpdateCount: input.outgoingUpdateCount,
    policyOperation: input.policyOperation,
    requestRecord: input.currentRecord,
    synced: input.synced,
    ...(input.writesDeferred ? { writesDeferred: true } : {}),
    writerProjectionGeneration: input.writerProjectionGeneration,
  };
}

interface RequestRemoteDocumentSyncInput {
  allowRecoveryBaseline?: boolean | undefined;
  currentDoc: DocumentState;
  currentRecord: DocumentRecord;
  encapsulationKeyPair: EncapsulationKeyPair | null;
  generation: DocumentStoreSyncGeneration;
  onOutgoingUpdatesMaterialized?:
    | ((updateIds: readonly string[]) => void)
    | undefined;
  pendingUpdates: PendingUpdateRecord[];
  /** The pass or workflow operation the sync's policy reads belong to. */
  policyOperation: PrincipalPolicyOperation;
  queuedUpdateCount?: number | undefined;
  /**
   * The Loro read window (`loroPassWindow.ts`) the page is read in. A
   * scheduled pass's pages `finalizeDocumentSync` saves, closing it, and the
   * pass settles it as it ends; rotation settlement settles its own once its
   * request is over.
   */
  loroWindow: DocumentSyncLoroWindow;
  state: DocumentStoreState;
  unavailableWriterLogMessage: string;
}

/**
 * The pull continuation a pass resumes, the processed cursor it sends, and
 * the page limit it asks for while isolating updates a death left
 * unattributed.
 */
interface PullStart {
  readonly continuation: DocumentStoreState["pullContinuation"];
  readonly maxPageUpdates: number | undefined;
  readonly processedThroughUpdateId: string | undefined;
}

/**
 * Where the document's pull stands, which decides whether a pause holds it,
 * and the processed cursor it starts after.
 */
function pullPosition(
  record: RequestRemoteDocumentSyncInput["currentRecord"],
  { continuation, maxPageUpdates, processedThroughUpdateId }: PullStart,
) {
  return {
    maxPageUpdates,
    minLsn: record.lastCommitLsn ?? undefined,
    processedThroughUpdateId,
    pullContinuation: continuation ?? undefined,
    pullRecoveryRequired: record.pullContinuationRecoveryRequired === true,
  };
}

/** Judges a page against the live document, skipping this scope's known voids. */
function documentImportJudge(
  input: RequestRemoteDocumentSyncInput,
  documentId: string,
): IncomingDocumentSyncUpdateValidator {
  const { generation, state } = input;
  return (result) =>
    judgeDocumentSyncImports({
      currentDocument: input.currentDoc,
      documentId,
      execSql: state.runtime.infra.execSql,
      isCurrent: () => isDocumentStoreSyncGenerationCurrent(state, generation),
      logError: state.runtime.util.logError,
      loroWindow: input.loroWindow,
      result,
      scope: { appKind: DOCUMENTS_APP_KIND, localId: state.localId },
    });
}

function createRemoteDocumentServiceForSync(
  runtime: DocumentStoreState["runtime"],
): RemoteDocumentService | null {
  const encapsulationSecretKey = unwrapSecretKeysFromRuntimeCrypto(
    runtime.crypto,
  );
  if (!encapsulationSecretKey) return null;
  return new RemoteDocumentService({
    api: runtime.apiClient,
    encapsulationSecretKey,
    execSql: runtime.infra.execSql,
    isRemoteSyncBlocked: runtime.util.isRemoteSyncBlocked,
  });
}

/**
 * The store's answer to a heal refused for coverage: the first refusal asks
 * for the pull-only pass that brings the history the heal lacked, and one
 * that follows a drained pull stays terminal.
 */
function documentStorePullBeforeHeal(
  state: DocumentStoreState,
  generation: DocumentStoreSyncGeneration,
): () => boolean {
  return () => {
    if (!isDocumentStoreSyncGenerationCurrent(state, generation)) return false;
    const pulls = recordHealRefused(state);
    if (pulls) requestDocumentStoreSync(state);
    return pulls;
  };
}

function runRemoteDocumentSync(
  input: RequestRemoteDocumentSyncInput,
  author: NonNullable<ReturnType<typeof resolveDocumentCreateAuthor>>,
  documentId: string,
  pullStart: PullStart,
  deferQueuedWrites: boolean,
) {
  const { currentDoc, currentRecord, generation, pendingUpdates, state } =
    input;
  const runtime = state.runtime;
  const writerProjectionGenerationAtStart = state.writerProjectionGeneration;
  state.awaitingAncestorRepair = false;
  // The generation's API client and executor with the pass's key.
  const remoteDocuments = createRemoteDocumentServiceForSync(runtime);
  if (!remoteDocuments) return Promise.resolve(null);
  return remoteDocuments.syncRemoteDocument({
    author,
    // Heal a stale content-key bundle from this full-history snapshot. Rotation
    // settlement disables this: it may submit only the ordinary local stream.
    ...(input.allowRecoveryBaseline === false
      ? {}
      : {
          buildRotationSnapshot: async () =>
            exportFullHistorySnapshot(currentDoc),
        }),
    ...(deferQueuedWrites ? { deferQueuedWrites: true } : {}),
    documentId,
    localVersionVector: encodeVersionVector(currentDoc),
    ...pullPosition(currentRecord, pullStart),
    onRemoteDocumentDeleted: ({ commitPurgeProof, documentId }) =>
      deleteUpstreamDeletedDocument(
        state,
        generation,
        currentRecord,
        documentId,
        commitPurgeProof,
      ),
    onSyncAbandoned: (reason) => {
      if (!isDocumentStoreSyncGenerationCurrent(state, generation)) return;
      const hintLandedMidPass = parkForAncestorRepair(
        state,
        reason,
        writerProjectionGenerationAtStart,
      );
      if (hintLandedMidPass) requestDocumentStoreSync(state);
    },
    onSyncTrace: (line) => runtime.util.log(`Documents: ${line}`),
    onReadOnlyProjectionFailure: documentRevalidationFailureHandler(
      state,
      generation,
    ),
    onIncomingUpdateIsolationFailure:
      documentIncomingUpdateIsolationFailureHandler(state, generation),
    onOutgoingUpdatesMaterialized: input.onOutgoingUpdatesMaterialized,
    onPullContinuationInvalidated: (continuation) =>
      invalidateDocumentStorePullContinuation({
        continuation,
        currentRecord,
        generation,
        state,
      }),
    onTerminalSubmitFailure: documentTerminalSubmitFailureHandler(
      state,
      generation,
    ),
    pendingUpdates,
    persistedState: currentRecord,
    pullBeforeHeal: documentStorePullBeforeHeal(state, generation),
    rebaseOntoFreshPeer: documentStorePeerRebaser(input),
    rekeyPendingUpdate: state.persistence.rekeyPendingUpdate,
    resolveProjectionUserKey: state.resolveProjectionUserKey,
    resolveWriterPublicKey: createDocumentWriterPublicKeyResolver({
      logPrefix: "Documents",
      runtime,
      writerKeyLabel: "writer key",
    }),
    stillCurrent: () => isDocumentStoreSyncGenerationCurrent(state, generation),
    validateIncomingUpdates: documentImportJudge(input, documentId),
    warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer({
      operation: input.policyOperation,
      preferLocalCurrent: pendingUpdates.length === 0,
    }),
    writerProjection:
      state.writerProjection?.documentId === currentRecord.documentId &&
      !isRejectedDecodedProjection(state.writerProjection)
        ? state.writerProjection
        : undefined,
  });
}

export async function requestRemoteDocumentSync(
  input: RequestRemoteDocumentSyncInput,
): Promise<DocumentSyncAttempt | null> {
  const {
    currentRecord,
    generation,
    pendingUpdates,
    state,
    unavailableWriterLogMessage,
  } = input;
  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) return null;
  // Captured before the network round trip: a hint that lands meanwhile
  // must keep the response's projection out of the cache.
  const writerProjectionGeneration = state.writerProjectionGeneration;

  const runtime = state.runtime;
  if (!currentRecord.documentId) return null;

  const requestedPullContinuation = state.pullContinuation;

  const author = resolveDocumentCreateAuthor(runtime);
  if (!author) {
    runtime.util.log(unavailableWriterLogMessage);
    return null;
  }

  const scope = { appKind: DOCUMENTS_APP_KIND, localId: state.localId };
  const processedThroughUpdateId = await readProcessedCursorForSync(
    generation.execSql,
    {
      documentId: currentRecord.documentId,
      frontier: currentRecord.snapshotEndVersion,
      scope,
    },
  );
  const maxPageUpdates = await claimThenReadDocumentSyncPageLimit({
    documentId: currentRecord.documentId,
    execSql: generation.execSql,
    isCurrent: () => isDocumentStoreSyncGenerationCurrent(state, generation),
    logError: state.runtime.util.logError,
    scope,
  });
  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) return null;
  const deferQueuedWrites =
    pendingUpdates.length > 0 &&
    shouldDeferDocumentStoreQueuedWrites(
      state,
      input.allowRecoveryBaseline !== false,
    );
  const synced = await runRemoteDocumentSync(
    input,
    author,
    currentRecord.documentId,
    {
      continuation: requestedPullContinuation,
      maxPageUpdates,
      processedThroughUpdateId,
    },
    deferQueuedWrites,
  );
  if (!isDocumentStoreSyncGenerationCurrent(state, generation)) return null;
  if (!synced) return null;

  const outgoingUpdateCount = input.queuedUpdateCount ?? pendingUpdates.length;
  return createDocumentSyncAttempt({
    currentRecord,
    loroWindow: input.loroWindow,
    outgoingUpdateCount,
    policyOperation: input.policyOperation,
    requestedPullContinuation,
    synced,
    writesDeferred: deferQueuedWrites,
    writerProjectionGeneration,
  });
}
