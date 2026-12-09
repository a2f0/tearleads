import {
  type AccessManifestBundleWireResponse,
  type DocumentContentKeyBundleResponse,
  type DocumentKekTargetsResponse,
  type DocumentSyncResponse,
  type DocumentWriterProjectionResponse,
  isAccessManifestBundleWireResponse,
  isDocumentContentKeyBundleResponse,
  isDocumentKekTargetsResponse,
} from "@tearleads/validators/response";
import { projectionIntegrityErrorCode } from "../../../data/documents/shared/projection/freshProjectionRetry";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  isRetryableDocumentSyncConflict,
  submitDocumentSync,
} from "../../../data/documents/shared/responses";
import { limitDocumentSyncRequestBytes } from "../../../data/documents/shared/sync/documentSyncOutgoingBatch";
import type {
  DocumentSyncApi,
  DocumentSyncPlan,
  IncomingDocumentSyncUpdateValidator,
  SyncRemoteDocumentResult,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import {
  type DocumentSyncPullContinuation,
  resolvePullContinuationMinLsn,
} from "../../../data/documents/shared/sync/syncPagination";
import type {
  DocumentCreateAuthor,
  DocumentWriterPublicKeyResolver,
  PersistedDocumentSyncState,
} from "../../../data/documents/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import type {
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../../../data/keyingProjectionVerification";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  assertRawContinuationCanRetry,
  refreshSyncAttemptWriterProjection,
  resolveSyncAttemptWriterProjection,
} from "../syncFailures";
import {
  abandonBlockedSync,
  isRoutinePullHeld,
} from "../syncFailures/syncAbandon";
import {
  handleUpstreamDeletedDocumentSyncFailure,
  type RemoteDocumentDeletionHandler,
  type TerminalSubmitFailureHandler,
} from "../syncFailures/syncFailureClassification";
import { DocumentRawHistoryUnavailableError } from "../syncPlan/syncContentKeys";
import { extractDocumentDekLogApi } from "../syncPlan/syncHistoricalContentKeys";
import { buildDocumentSyncPlan } from "../syncPlan/syncPlanIdentity";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";
import { withPullCompletion } from "./pullOutcome";
import { settleEmptyReadOnlyPage } from "./readOnlyEmptyPage";
import {
  handleReadOnlyProjectionCompletionError,
  REFRESH_CACHED_PROJECTION,
} from "./readOnlyProjectionFailure";
import type { RemoteDocumentSyncPass } from "./remoteDocumentSyncPass";
import { syncRemoteDocumentResultFromResponse } from "./syncResponseResult";
import { type DocumentSyncTraceEmitter, traceSubmitFailed } from "./syncTrace";

const SUBMITTED_PLAN_MISMATCH = Symbol("submitted plan mismatch");

/**
 * The server omits `authorizationTargets` and the current content-key bundle
 * relative to the `(contentKeyEpoch, expectedLinkSetManifestHash,
 * expectedTargetHash)` submitted in the sync request. If the verified writer
 * projection has since moved to a different bundle or target hash (such as
 * after a container share), validating the response against the newer plan
 * would refill omitted wire fields from the wrong bundle.
 */
function submittedPlanMatchesMaterializedPlan(
  submittedPlan: DocumentSyncPlan,
  materializedPlan: DocumentSyncPlan,
): boolean {
  return (
    submittedPlan.contentKeyEpoch === materializedPlan.contentKeyEpoch &&
    submittedPlan.expectedLinkSetManifestHash ===
      materializedPlan.expectedLinkSetManifestHash &&
    submittedPlan.expectedTargetHash === materializedPlan.expectedTargetHash
  );
}

async function completeReadOnlyRemoteDocumentSyncWithProjection(
  input: Omit<ReadOnlyDocumentSyncCompletionInput, "writerProjection"> & {
    writerProjection: DocumentWriterProjectionResponse;
  },
): Promise<SyncRemoteDocumentResult | typeof SUBMITTED_PLAN_MISMATCH> {
  const materializedPlan = await buildMaterializedDocumentSyncPlan({
    author: input.author,
    dekLogApi: extractDocumentDekLogApi(input.apiClient),
    execSql: input.execSql,
    historyVerification: input.historyVerification,
    localVersionVector: input.localVersionVector,
    maxPageUpdates: input.maxPageUpdates,
    minLsn: resolvePullContinuationMinLsn(input.pullContinuation, input.minLsn),
    processedThroughUpdateId: input.processedThroughUpdateId,
    pullCursor: input.pullContinuation?.cursor,
    onSyncTrace: input.onSyncTrace,
    pendingUpdates: [],
    signedAt: input.signedAt,
    targetSecretKey: input.targetSecretKey,
    writerProjection: input.writerProjection,
    ...projectionVerificationOptions(input),
  });
  if (
    !submittedPlanMatchesMaterializedPlan(
      input.submittedPlan,
      materializedPlan.plan,
    )
  ) {
    return SUBMITTED_PLAN_MISMATCH;
  }

  const result = await syncRemoteDocumentResultFromResponse({
    ...projectionVerificationOptions(input),
    dekLogApi: extractDocumentDekLogApi(input.apiClient),
    execSql: input.execSql,
    materializedPlan,
    recoveryPendingUpdatesById: new Map(),
    resolveWriterPublicKey: input.resolveWriterPublicKey,
    response: input.response,
    targetSecretKey: input.targetSecretKey,
    validateIncomingUpdates: input.validateIncomingUpdates,
    writerProjection: input.writerProjection,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
  });
  return withPullCompletion(result, input.pullComplete);
}

function parsePersistedDocumentSyncRecord<T>(
  value: string | null | undefined,
  label: string,
  isRecord: (value: unknown) => value is T,
): T | null {
  if (!value) {
    return null;
  }

  try {
    const record = readCanonicalRecord(JSON.parse(value), label);
    return isRecord(record) ? record : null;
  } catch {
    return null;
  }
}

function parsePersistedDocumentSyncState(
  persistedState: PersistedDocumentSyncState | null | undefined,
  documentId: string,
): {
  contentKeyBundle: DocumentContentKeyBundleResponse;
  documentKekTargets: DocumentKekTargetsResponse;
  documentManifest: AccessManifestBundleWireResponse;
} | null {
  if (persistedState?.documentId !== documentId) {
    return null;
  }

  const contentKeyBundle = parsePersistedDocumentSyncRecord(
    persistedState.contentKeyBundle,
    "Persisted document sync content-key bundle",
    isDocumentContentKeyBundleResponse,
  );
  const documentKekTargets = parsePersistedDocumentSyncRecord(
    persistedState.documentKekTargets,
    "Persisted document sync KEK targets",
    isDocumentKekTargetsResponse,
  );
  const documentManifest = parsePersistedDocumentSyncRecord(
    persistedState.documentManifestBundle,
    "Persisted document sync manifest",
    isAccessManifestBundleWireResponse,
  );

  if (!contentKeyBundle || !documentKekTargets || !documentManifest) {
    return null;
  }
  return {
    contentKeyBundle,
    documentKekTargets,
    documentManifest,
  };
}

async function buildReadOnlyDocumentSyncPlanFromPersistedState(input: {
  author: DocumentCreateAuthor;
  documentId: string;
  historyVerification?: boolean | undefined;
  localVersionVector: string | null;
  maxPageUpdates?: number | undefined;
  minLsn?: string | undefined;
  processedThroughUpdateId?: string | undefined;
  pullContinuation?: DocumentSyncPullContinuation | undefined;
  persistedState?: PersistedDocumentSyncState | null | undefined;
  signedAt?: string | undefined;
}): Promise<DocumentSyncPlan | null> {
  const persisted = parsePersistedDocumentSyncState(
    input.persistedState,
    input.documentId,
  );
  if (!persisted) {
    return null;
  }

  const plan = await buildDocumentSyncPlan({
    author: input.author,
    contentKeyBundle: persisted.contentKeyBundle,
    documentId: input.documentId,
    documentKekTargets: persisted.documentKekTargets,
    documentManifest: persisted.documentManifest,
    historyVerification: input.historyVerification,
    localVersionVector: input.localVersionVector,
    maxPageUpdates: input.maxPageUpdates,
    minLsn: resolvePullContinuationMinLsn(input.pullContinuation, input.minLsn),
    outgoingUpdates: [],
    processedThroughUpdateId: input.processedThroughUpdateId,
    pullCursor: input.pullContinuation?.cursor,
    signedAt: input.signedAt,
  });
  const request = limitDocumentSyncRequestBytes(plan.request);
  return request === plan.request ? plan : { ...plan, request };
}

type PersistedReadOnlyDocumentSyncResult =
  | {
      kind: "completed";
      result: SyncRemoteDocumentResult | null;
    }
  | {
      kind: "not_completed";
      staleProjection?: true | undefined;
      writerProjection?: DocumentWriterProjectionResponse | undefined;
    };

interface ReadOnlyDocumentSyncCompletionInput {
  apiClient: DocumentSyncApi;
  author: DocumentCreateAuthor;
  documentId: string;
  execSql: ExecSql;
  historyVerification?: boolean | undefined;
  localVersionVector: string | null;
  maxPageUpdates?: number | undefined;
  minLsn?: string | undefined;
  processedThroughUpdateId?: string | undefined;
  pullContinuation?: DocumentSyncPullContinuation | undefined;
  onReadOnlyProjectionFailure?: TerminalSubmitFailureHandler | undefined;
  onRemoteDocumentDeleted?: RemoteDocumentDeletionHandler | undefined;
  onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  pullComplete: boolean;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  resolveWriterPublicKey: DocumentWriterPublicKeyResolver;
  response: DocumentSyncResponse;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  submittedPlan: DocumentSyncPlan;
  targetSecretKey: UnwrapSecretKey;
  validateIncomingUpdates: IncomingDocumentSyncUpdateValidator;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
  writerProjection?: DocumentWriterProjectionResponse | undefined;
}

type ReadOnlyCompletionOutcome =
  | DocumentRawHistoryUnavailableError
  | SyncRemoteDocumentResult
  | null
  | typeof REFRESH_CACHED_PROJECTION
  | typeof SUBMITTED_PLAN_MISMATCH;

function notCompletedAfterPlanMismatch(
  input: Pick<
    ReadOnlyDocumentSyncCompletionInput,
    "historyVerification" | "pullContinuation"
  >,
  writerProjection: DocumentWriterProjectionResponse,
): PersistedReadOnlyDocumentSyncResult {
  assertRawContinuationCanRetry(
    input.historyVerification,
    input.pullContinuation,
  );
  return { kind: "not_completed", writerProjection };
}

async function tryCompleteReadOnlyRemoteDocumentSyncWithProjection(input: {
  allowCachedProjectionRefresh: boolean;
  completion: ReadOnlyDocumentSyncCompletionInput;
  writerProjection: DocumentWriterProjectionResponse;
}): Promise<ReadOnlyCompletionOutcome> {
  try {
    return await completeReadOnlyRemoteDocumentSyncWithProjection({
      ...input.completion,
      writerProjection: input.writerProjection,
    });
  } catch (error) {
    return handleReadOnlyProjectionCompletionError(error, {
      allowCachedProjectionRefresh: input.allowCachedProjectionRefresh,
      historyVerification: input.completion.historyVerification,
    });
  }
}

async function retryReadOnlyCompletionWithFreshProjection(
  input: ReadOnlyDocumentSyncCompletionInput,
  unavailableError: DocumentRawHistoryUnavailableError | undefined,
): Promise<PersistedReadOnlyDocumentSyncResult> {
  const freshWriterProjection = await refreshSyncAttemptWriterProjection({
    apiClient: input.apiClient,
    documentId: input.documentId,
    onRemoteDocumentDeleted: input.onRemoteDocumentDeleted,
    onSyncTrace: input.onSyncTrace,
    onTerminalFailure: input.onReadOnlyProjectionFailure,
    stillCurrent: input.stillCurrent,
    unavailableError,
  });
  if (!freshWriterProjection) return { kind: "completed", result: null };
  const freshResult = await tryCompleteReadOnlyRemoteDocumentSyncWithProjection(
    {
      allowCachedProjectionRefresh: false,
      completion: input,
      writerProjection: freshWriterProjection,
    },
  );
  if (freshResult === SUBMITTED_PLAN_MISMATCH) {
    return notCompletedAfterPlanMismatch(input, freshWriterProjection);
  }
  if (
    freshResult === REFRESH_CACHED_PROJECTION ||
    freshResult instanceof DocumentRawHistoryUnavailableError
  ) {
    throw new Error("Fresh document projection unexpectedly requested refresh");
  }
  return freshResult
    ? { kind: "completed", result: freshResult }
    : { kind: "not_completed" };
}

async function completeReadOnlyRemoteDocumentSyncWithUpdates(
  input: ReadOnlyDocumentSyncCompletionInput,
): Promise<PersistedReadOnlyDocumentSyncResult> {
  const reusableWriterProjection =
    input.writerProjection?.documentId === input.documentId
      ? input.writerProjection
      : null;
  const writerProjection =
    reusableWriterProjection ??
    (await resolveSyncAttemptWriterProjection({
      apiClient: input.apiClient,
      documentId: input.documentId,
      onRemoteDocumentDeleted: input.onRemoteDocumentDeleted,
      onSyncTrace: input.onSyncTrace,
      onTerminalFailure: input.onReadOnlyProjectionFailure,
      reusableWriterProjection: null,
      stillCurrent: input.stillCurrent,
    }));
  if (!writerProjection) return { kind: "completed", result: null };
  let result: ReadOnlyCompletionOutcome = null;
  let retryAfterRollback = false;
  try {
    result = await tryCompleteReadOnlyRemoteDocumentSyncWithProjection({
      allowCachedProjectionRefresh:
        input.historyVerification === true || Boolean(reusableWriterProjection),
      completion: input,
      writerProjection,
    });
  } catch (error) {
    if (projectionIntegrityErrorCode(error) !== "rollback") throw error;
    retryAfterRollback = true;
  }
  if (result === SUBMITTED_PLAN_MISMATCH && !reusableWriterProjection) {
    return notCompletedAfterPlanMismatch(input, writerProjection);
  }
  if (
    !retryAfterRollback &&
    result !== REFRESH_CACHED_PROJECTION &&
    result !== SUBMITTED_PLAN_MISMATCH &&
    !(result instanceof DocumentRawHistoryUnavailableError) &&
    (result || !reusableWriterProjection)
  ) {
    return { kind: "completed", result };
  }
  return retryReadOnlyCompletionWithFreshProjection(
    input,
    result instanceof DocumentRawHistoryUnavailableError ? result : undefined,
  );
}

async function syncReadOnlyRemoteDocumentFromPersistedState(
  input: Omit<
    ReadOnlyDocumentSyncCompletionInput,
    "pullComplete" | "response" | "submittedPlan"
  > &
    Pick<
      RemoteDocumentSyncPass,
      "isRemoteSyncBlocked" | "onSyncAbandoned" | "onTerminalSubmitFailure"
    > & {
      persistedState?: PersistedDocumentSyncState | null | undefined;
    },
): Promise<PersistedReadOnlyDocumentSyncResult> {
  let plan: DocumentSyncPlan | null;
  try {
    plan = await buildReadOnlyDocumentSyncPlanFromPersistedState(input);
  } catch {
    plan = null;
  }
  if (!plan) {
    return { kind: "not_completed" };
  }
  if (input.stillCurrent?.() === false) {
    return { kind: "completed", result: null };
  }
  // The persisted manifest names the organization, so a held pull stops
  // here without a request.
  if (isRoutinePullHeld(input, plan.organizationId)) {
    return { kind: "completed", result: abandonBlockedSync(input) };
  }
  const submitted = await submitDocumentSync({
    apiClient: input.apiClient,
    expectedCommitLsnMode: input.pullContinuation?.commitLsnMode,
    plan,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) {
    return { kind: "completed", result: null };
  }
  if (!submitted) {
    return { kind: "completed", result: null };
  }
  if (!submitted.ok) {
    if (
      await handleUpstreamDeletedDocumentSyncFailure({
        documentId: input.documentId,
        failure: submitted,
        onRemoteDocumentDeleted: input.onRemoteDocumentDeleted,
      })
    ) {
      return { kind: "completed", result: null };
    }

    if (isRetryableDocumentSyncConflict(submitted)) {
      traceSubmitFailed(input.onSyncTrace, {
        action: "retry",
        code: submitted.code,
        documentId: input.documentId,
        status: submitted.status,
      });
      assertRawContinuationCanRetry(
        input.historyVerification,
        input.pullContinuation,
      );
      // The cached writerProjection was captured alongside the now-stale
      // persisted state, so reusing it on attempt 1 would hit the same conflict.
      return { kind: "not_completed", staleProjection: true };
    }

    traceSubmitFailed(input.onSyncTrace, {
      action: "stop",
      code: submitted.code,
      documentId: input.documentId,
      status: submitted.status,
    });
    submitted.report();
    return { kind: "completed", result: null };
  }

  if (submitted.response.updates.length > 0) {
    return completeReadOnlyRemoteDocumentSyncWithUpdates({
      ...input,
      pullComplete: submitted.pullComplete,
      response: submitted.response,
      submittedPlan: plan,
    });
  }

  const settled = await settleEmptyReadOnlyPage(input, plan, submitted);
  return settled
    ? { kind: "completed", result: settled }
    : { kind: "not_completed" };
}

export async function tryPersistedReadOnlyDocumentSync(
  input: RemoteDocumentSyncPass,
  resolveProjectionUserKey: ProjectionUserKeyResolver,
): Promise<PersistedReadOnlyDocumentSyncResult | null> {
  if (input.stillCurrent?.() === false) return null;
  if ((input.pendingUpdates ?? []).length > 0) return null;

  return syncReadOnlyRemoteDocumentFromPersistedState({
    ...input,
    resolveProjectionUserKey,
  });
}
