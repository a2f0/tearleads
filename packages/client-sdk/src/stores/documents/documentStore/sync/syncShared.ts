import { deriveStableDocumentId } from "../../../../data/documents/shared/stableDocumentId";
import {
  classifyDatabaseFailure,
  classifySyncSubmitRefusal,
  DOCUMENTS_APP_KIND,
  type DocumentRecord,
  DocumentRecordRepository,
  type DocumentSyncUpdateIsolationError,
  describeDocumentRevalidationFailure,
  describeDocumentSyncSubmitFailure,
  type PendingUpdateRecord,
  RemoteDocumentService,
  resolveDocumentCreateAuthor,
  retryWhileDatabaseBusy,
  runSerializedSqlMutation,
  type SyncRefusalCode,
} from "../../../../workflows/documents";
import { reportDocumentSyncQuarantine } from "../../../../workflows/documents/sync/reportDocumentSyncQuarantine";
import type { PrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../../../workflows/shared/runtimeInput";
import { chainIdentityWrite } from "../identityWriteChain";
import {
  type DocumentState,
  type DocumentStoreState,
  type EncapsulationKeyPair,
  markDocumentStoreRemoved,
} from "../state";
import { installDocumentWriterProjection } from "../writerProjectionGeneration";
import {
  type CreateSeed,
  type DeferredBindSeed,
  persistCreatedRemoteDocument,
} from "./createdDocumentPersistence";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationCurrent,
} from "./syncGeneration";
import { recordPlannedRemoteDocumentId } from "./syncRemoteSignals";

/**
 * Record a refused read-only revalidation on this document's failure row, so
 * a document that can never refresh stops failing silently (edge-case row
 * 13). 403s stay suppressed on purpose — a read-only 403 must never flag
 * unattempted local edits (row 9) — and the row clears on the next clean
 * pass like every other sync failure.
 */
export function documentRevalidationFailureHandler(
  state: DocumentStoreState,
  generation?: DocumentStoreSyncGeneration,
) {
  return documentSyncFailureHandler({
    describeFailure: describeDocumentRevalidationFailure,
    generation,
    resolveCode: (failure) =>
      failure.status === 402 ? "billing_paused" : "revalidation_refused",
    state,
    suppressForbidden: true,
  });
}

/**
 * Record a terminal submit failure on this document's write-queue row. Shared
 * by every store pass that can submit queued writes (create and sync), so
 * re-key exhaustion and denial failures surface no matter which pass hits
 * them first.
 */
export function documentTerminalSubmitFailureHandler(
  state: DocumentStoreState,
  generation?: DocumentStoreSyncGeneration,
) {
  return documentSyncFailureHandler({
    describeFailure: describeDocumentSyncSubmitFailure,
    generation,
    state,
  });
}

/** Persist quarantine and report its Error through the host's diagnostics. */
export function documentIncomingUpdateIsolationFailureHandler(
  state: DocumentStoreState,
  generation?: DocumentStoreSyncGeneration,
) {
  const recordFailure = documentSyncFailureHandler({
    describeFailure: (failure) => failure.message,
    generation,
    resolveCode: () => "incoming_update_quarantined",
    state,
  });
  return async (failure: DocumentSyncUpdateIsolationError) => {
    await recordFailure({ message: failure.message, status: null });
    if (generation && !isDocumentStoreSyncGenerationCurrent(state, generation))
      return;
    reportDocumentSyncQuarantine(
      generation?.currentDoc ?? state.doc ?? state,
      state.runtime.util.logError,
      failure,
    );
  };
}

/**
 * The generation recheck runs INSIDE the serialized mutation (like the
 * attachment failure path): a teardown (discard/reset) that wins the ordering
 * deletes this document's rows first and invalidates the generation, so a
 * stale handler can never resurrect a deleted or orphan failure row
 * afterwards.
 */
function documentSyncFailureHandler(input: {
  describeFailure: (failure: {
    readonly code?: string | undefined;
    readonly message: string;
    readonly status: number | null;
  }) => string;
  generation: DocumentStoreSyncGeneration | undefined;
  resolveCode?:
    | ((failure: {
        readonly code?: string | undefined;
        readonly message: string;
        readonly status: number | null;
      }) => SyncRefusalCode)
    | undefined;
  state: DocumentStoreState;
  suppressForbidden?: boolean;
}) {
  const { generation, state } = input;
  return async (failure: {
    readonly code?: string | undefined;
    readonly message: string;
    readonly status: number | null;
  }) => {
    if (input.suppressForbidden && failure.status === 403) {
      return;
    }

    await runSerializedSqlMutation(
      generation?.execSql ?? state.runtime.infra.execSql,
      async (lockedExecSql) => {
        if (
          generation &&
          !isDocumentStoreSyncGenerationCurrent(state, generation)
        ) {
          return;
        }
        await new DocumentRecordRepository(
          lockedExecSql,
        ).recordDocumentSyncFailure(
          { appKind: DOCUMENTS_APP_KIND, localId: state.localId },
          {
            attemptedAt: new Date().toISOString(),
            code: input.resolveCode
              ? input.resolveCode(failure)
              : classifySyncSubmitRefusal(failure),
            message: input.describeFailure(failure),
          },
        );
      },
    );
  };
}

/** Whether the record holds what a completed pull leaves behind. */
export function hasPersistedRemoteDocumentSyncState(
  record: DocumentRecord,
): boolean {
  return (
    record.lastCommitLsn !== null &&
    record.contentKeyBundle !== null &&
    record.documentKekTargets !== null &&
    record.documentManifestBundle !== null
  );
}

export function shouldSkipCleanScheduledDocumentSync(input: {
  currentRecord: DocumentRecord;
  pendingUpdates: readonly PendingUpdateRecord[];
  state: DocumentStoreState;
}): boolean {
  return (
    input.pendingUpdates.length === 0 &&
    input.state.pendingAttachments.length === 0 &&
    input.state.pullContinuation === null &&
    !input.currentRecord.pullContinuationRecoveryRequired &&
    !input.state.remoteUpdatePending &&
    hasPersistedRemoteDocumentSyncState(input.currentRecord)
  );
}

/**
 * True when the store's container exists locally but has not been created on
 * the server yet (its own create intent is still pending). Creating a document
 * inside it would 404 on the container writer projection and surface a
 * spurious sync error; the container-contents lane re-arms document sync once
 * the container lands. An unknown or unqueryable container resolves false so
 * store-level consumers without container persistence keep creating eagerly.
 * A read refused behind another tab's transaction says nothing about the
 * container, so it is retried and, past the retry bound, thrown (#3360).
 */
export async function isContainerAwaitingRemoteCreate(
  state: DocumentStoreState,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const containerId = state.runtime.state.containerId;
  if (!containerId) {
    return false;
  }

  try {
    const rows = await retryWhileDatabaseBusy(
      () =>
        state.runtime.infra.execSql(
          "SELECT server_created_at FROM containers WHERE id = :containerId",
          { ":containerId": containerId },
        ),
      { isCurrent },
    );
    const row = rows[0];
    return row !== undefined && Reflect.get(row, "server_created_at") == null;
  } catch (error) {
    if (classifyDatabaseFailure(error) === "busy") throw error;
    return false;
  }
}

async function hasDurableDocumentForCreate(
  state: DocumentStoreState,
  isCurrent: () => boolean,
): Promise<boolean> {
  // A bulk import can leave this store queued long after trash purged its
  // durable row. The persistence guard runs too late to prevent an orphaned
  // remote create, so check existence before beginning the network work.
  const record = await state.persistence.loadDocument(
    state.runtime.infra.execSql,
    state.localId,
  );
  if (!isCurrent()) return false;
  if (record) return true;
  markDocumentStoreRemoved(state);
  return false;
}

function createRemoteDocumentServiceForCreate(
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
    logError: runtime.util.logError,
  });
}

export async function ensureRemoteDocument(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  nextRecord: DocumentRecord | null,
  _encapsulationKeyPair: EncapsulationKeyPair | null,
  policyOperation: PrincipalPolicyOperation,
  generation?: DocumentStoreSyncGeneration,
  seed?: CreateSeed,
  deferredSeed?: DeferredBindSeed,
): Promise<DocumentRecord | null> {
  const generationIsCurrent = () =>
    !generation || isDocumentStoreSyncGenerationCurrent(state, generation);
  if (!generationIsCurrent()) return state.record ?? nextRecord;

  if (nextRecord?.documentId) {
    return nextRecord;
  }

  const runtime = state.runtime;
  if (!runtime.state.containerId) {
    runtime.util.log(
      "Documents: cannot create a remote document without a container.",
    );
    // A local-only document with no container scope (e.g. a last-link orphan
    // from a tombstone cascade, docs/sync/edge-cases.md row 3) can never
    // create; record the stuck state durably so the write queue surfaces it
    // instead of this lane going silent on every trigger.
    await documentTerminalSubmitFailureHandler(
      state,
      generation,
    )({
      code: "document_missing_local_container",
      message: "Local document has no container for its remote create",
      status: null,
    });
    return nextRecord;
  }

  const author = resolveDocumentCreateAuthor(runtime);
  if (!author) {
    runtime.util.log(
      "Documents: skipped remote create because the writer context is unavailable.",
    );
    return nextRecord;
  }

  const documentId =
    nextRecord?.recoveryDocumentId ??
    (await deriveStableDocumentId(state.localId));
  if (!generationIsCurrent()) return state.record ?? nextRecord;
  // Hints for the document can arrive before the create's response installs
  // its id; see recordPlannedRemoteDocumentId.
  recordPlannedRemoteDocumentId(state, documentId);

  if (!(await hasDurableDocumentForCreate(state, generationIsCurrent)))
    return state.record;

  const writerProjectionGeneration = state.writerProjectionGeneration;
  // The runtime this create read before its awaits, with the pass's key.
  const remoteDocuments = createRemoteDocumentServiceForCreate(runtime);
  if (!remoteDocuments) return nextRecord;
  const created = await remoteDocuments.createRemoteDocument({
    author,
    containerId: runtime.state.containerId,
    ...(seed
      ? { seedUpdate: seed.update }
      : { deferredSeedUpdate: deferredSeed?.update }),
    // Derive the remote id from the stable local id so a retry after a lost
    // create response re-sends the same id and adopts the existing remote
    // document instead of creating a duplicate.
    documentId,
    onTerminalSubmitFailure: documentTerminalSubmitFailureHandler(
      state,
      generation,
    ),
    resolveProjectionUserKey: state.resolveProjectionUserKey,
    stillCurrent: generationIsCurrent,
    warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer({
      operation: policyOperation,
    }),
  });
  if (!generationIsCurrent()) return state.record ?? nextRecord;
  if (!created) {
    return nextRecord;
  }

  return chainIdentityWrite(state, async () => {
    if (!generationIsCurrent()) return state.record ?? nextRecord;

    // A concurrent relink (e.g. live duplicate-facade resolution) may have
    // assigned this store a different remote identity while the create round
    // trip was in flight. That identity wins: persisting the created one here
    // would clobber the relink. The just-created remote document is left an
    // orphan, the same benign outcome as a lost create response.
    const liveDocumentId = state.record?.documentId;
    if (liveDocumentId && liveDocumentId !== created.documentId) {
      return state.record;
    }

    runtime.util.log(`Created document: ${created.documentId}`);
    installDocumentWriterProjection(
      state,
      created.writerProjection,
      writerProjectionGeneration,
    );

    // This persist is a remote-identity write (documentId + content keys), not a
    // content change. It runs after a network round trip, during which the user
    // may have kept typing into a brand-new note. The Loro doc is mutated
    // asynchronously on the write chain, so it can lag the optimistic snapshot;
    // re-deriving text/structured fields from the doc here would republish that
    // stale read over the live editor value and drop the just-typed characters
    // (the new-note "type immediately" race). Preserve the optimistic snapshot —
    // documentId/keys still propagate via state.record, independent of the
    // snapshot text — matching finalizeDocumentSync and the keystroke writes.
    // A committed seed settles its row in this persist, so the pass needs no
    // sync request.
    const persisted = await persistCreatedRemoteDocument({
      created,
      currentDoc,
      generation,
      seed,
      state,
    });
    if (persisted && created.deferredSeed) {
      deferredSeed?.onSigned(created.deferredSeed);
    }
    return persisted?.record ?? state.record ?? nextRecord;
  });
}
