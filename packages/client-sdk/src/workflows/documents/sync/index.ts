import { KeyingVerificationError } from "@tearleads/crypto";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import type {
  MaterializedDocumentSyncPlan,
  SyncRemoteDocumentResult,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import { isDocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import {
  type DocumentSyncPullContinuation,
  InvalidDocumentSyncPullContinuationError,
} from "../../../data/documents/shared/sync/syncPagination";
import {
  isProjectionVerificationCancelledError,
  type ProjectionUserKeyResolver,
  requireProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import { createVerifiedRemoteDocumentDeletionHandler } from "../purge";
import type { RemoteDocumentCollaborators } from "../remote/remoteDocumentCollaborators";
import {
  assertRawContinuationCanRetry,
  resolveSyncAttemptWriterProjection,
  submitDocumentSyncAttemptIfAllowed,
} from "../syncFailures";
import {
  abandonAfterRetryableConflicts,
  abandonBlockedSync,
} from "../syncFailures/syncAbandon";
import { recoverablePendingUpdates } from "../syncPlan/syncPlanRequestBounds";
import { requireStandaloneAncestorRepairs } from "../syncRekeys/syncContainerRekeyPreparation";
import { recoveryLocalVersionVector } from "../syncRekeys/syncRecoveryRekey";
import { tryPersistedReadOnlyDocumentSync } from "./readOnlySync";
import type {
  RemoteDocumentSyncPass,
  SyncRemoteDocumentRequest,
} from "./remoteDocumentSyncPass";
import {
  planDocumentSyncAttempt,
  projectionFailureHandler,
} from "./syncAttemptPlanning";
import type {
  RemoteDocumentSyncAttemptOutcome,
  RemoteDocumentSyncAttemptState,
} from "./syncAttemptState";
import { rebaseAfterPeerRefusal } from "./syncPeerRebase";
import { resolveSubmittedDocumentSyncResult } from "./syncSubmittedResult";

/**
 * A retryable stale-projection conflict means this writer projection is behind
 * the server. Evict only this document so the next attempt re-derives targets.
 */
function evictStaleProjectionForRetry(input: RemoteDocumentSyncPass): void {
  input.onWriterProjectionEvicted?.();
  input.apiClient.evictDocumentWriterProjection?.(input.documentId);
}

async function submitPlannedSyncAttempt(args: {
  attempt: number;
  canRetryStaleCarriedEpoch: boolean;
  materializedPlan: MaterializedDocumentSyncPlan;
  maxAttempts: number;
  pendingUpdates: readonly PendingUpdateRecord[];
  pullContinuation?: DocumentSyncPullContinuation | undefined;
  sync: RemoteDocumentSyncPass;
  failureBlocksQueuedWrites: boolean;
}) {
  try {
    return await submitDocumentSyncAttemptIfAllowed({
      apiClient: args.sync.apiClient,
      attempt: args.attempt,
      canRebaseOntoFreshPeer: args.sync.rebaseOntoFreshPeer !== undefined,
      canRetryStaleCarriedEpoch: args.canRetryStaleCarriedEpoch,
      documentId: args.sync.documentId,
      expectedCommitLsnMode: args.pullContinuation?.commitLsnMode,
      isRemoteSyncBlocked: args.sync.isRemoteSyncBlocked,
      maxAttempts: args.maxAttempts,
      onInlineRepairRefused: () => requireStandaloneAncestorRepairs(args.sync),
      onRemoteDocumentDeleted: args.sync.onRemoteDocumentDeleted,
      onOutgoingUpdatesMaterialized: args.sync.onOutgoingUpdatesMaterialized,
      onSyncTrace: args.sync.onSyncTrace,
      onTerminalSubmitFailure: args.sync.onTerminalSubmitFailure,
      onWriterProjectionEvicted: args.sync.onWriterProjectionEvicted,
      pendingUpdates: args.pendingUpdates,
      plan: args.materializedPlan.plan,
      pull: {
        historyVerification: args.sync.historyVerification,
        minLsn: args.sync.minLsn,
        // The cursor the pass started with: one invalidated during this pass
        // still marks a pull under way, which must be allowed to restart.
        pullContinuation: args.sync.pullContinuation ?? args.pullContinuation,
        pullRecoveryRequired: args.sync.pullRecoveryRequired,
      },
      failureBlocksQueuedWrites: args.failureBlocksQueuedWrites,
      stillCurrent: args.sync.stillCurrent,
      warmReferencedPrincipalPolicies:
        args.sync.warmReferencedPrincipalPolicies,
    });
  } catch (error) {
    if (
      error instanceof InvalidDocumentSyncPullContinuationError &&
      args.pullContinuation !== undefined &&
      args.sync.historyVerification !== true
    ) {
      return "retry" as const;
    }
    throw error;
  }
}

function resolveAttemptProjection(
  input: RemoteDocumentSyncPass,
  failureBlocksQueuedWrites: boolean,
  reusableWriterProjection: DocumentWriterProjectionResponse | null,
) {
  return resolveSyncAttemptWriterProjection({
    apiClient: input.apiClient,
    documentId: input.documentId,
    onRemoteDocumentDeleted: input.onRemoteDocumentDeleted,
    onSyncAbandoned: input.onSyncAbandoned,
    onSyncTrace: input.onSyncTrace,
    onTerminalFailure: projectionFailureHandler(
      input,
      failureBlocksQueuedWrites,
    ),
    reusableWriterProjection,
    stillCurrent: input.stillCurrent,
  });
}
function resolveRemoteSyncProjectionUserKey(input: RemoteDocumentSyncPass) {
  return requireProjectionUserKeyResolver(
    input.resolveProjectionUserKey,
    "Remote document sync",
  );
}

async function invalidatePullCursor(
  input: RemoteDocumentSyncPass,
  pullContinuation: DocumentSyncPullContinuation | undefined,
): Promise<undefined> {
  if (pullContinuation !== undefined) {
    await input.onPullContinuationInvalidated?.(pullContinuation);
  }
  return undefined;
}

async function preparePersistedDocumentSync(
  input: RemoteDocumentSyncPass,
  resolveProjectionUserKey: ProjectionUserKeyResolver,
): Promise<
  | { readonly kind: "completed"; result: SyncRemoteDocumentResult | null }
  | {
      readonly kind: "continue";
      pullContinuation: DocumentSyncPullContinuation | undefined;
      reusableWriterProjection: DocumentWriterProjectionResponse | null;
    }
> {
  let pullContinuation = input.pullContinuation;
  let reusableWriterProjection = input.writerProjection ?? null;
  try {
    const persisted = await tryPersistedReadOnlyDocumentSync(
      input,
      resolveProjectionUserKey,
    );
    if (persisted?.kind === "completed") return persisted;
    if (persisted?.kind === "not_completed") {
      if (persisted.staleProjection) {
        reusableWriterProjection = null;
        evictStaleProjectionForRetry(input);
      }
      if (input.historyVerification !== true) {
        pullContinuation = await invalidatePullCursor(input, pullContinuation);
      }
    }
  } catch (error) {
    if (
      !(error instanceof InvalidDocumentSyncPullContinuationError) ||
      pullContinuation === undefined ||
      input.historyVerification === true
    ) {
      throw error;
    }
    pullContinuation = await invalidatePullCursor(input, pullContinuation);
  }
  return { kind: "continue", pullContinuation, reusableWriterProjection };
}

function failureBlocksQueuedWrites(input: {
  readonly pendingUpdates: readonly PendingUpdateRecord[];
  readonly recoveryPendingUpdateCount: number;
}): boolean {
  return (
    input.pendingUpdates.length > 0 || input.recoveryPendingUpdateCount > 0
  );
}

async function retryRemoteSyncAttempt(
  sync: RemoteDocumentSyncPass,
  continuation: DocumentSyncPullContinuation | undefined,
): Promise<RemoteDocumentSyncAttemptOutcome> {
  evictStaleProjectionForRetry(sync);
  return {
    kind: "retry",
    pullContinuation: await invalidatePullCursor(sync, continuation),
  };
}

type SubmittedSyncAttempt = Awaited<
  ReturnType<typeof submitPlannedSyncAttempt>
>;

/** A submit the server answered with a recovery to run instead of a result. */
type SyncRecoveryRequest = Exclude<
  SubmittedSyncAttempt,
  | string
  | { readonly kind: "completed" }
  | { readonly kind: "retry_with_projection" }
>;

async function recoveryOutcome(
  sync: RemoteDocumentSyncPass,
  request: SyncRecoveryRequest,
): Promise<RemoteDocumentSyncAttemptOutcome> {
  if (request.kind === "rebase_peer") {
    // The host's rebase changes the queue and requests the pass that sends it.
    return {
      kind: "complete",
      result: await rebaseAfterPeerRefusal(sync, request),
    };
  }
  // A lost response may mean the server committed both this update id and an
  // inline container rekey. Force the read-only recovery pass to observe that
  // committed successor projection instead of reusing a cached predecessor.
  evictStaleProjectionForRetry(sync);
  return { kind: "recover", updates: request.recoveryPendingUpdatesById };
}

async function resolveSubmittedAttemptOutcome(input: {
  materializedPlan: MaterializedDocumentSyncPlan;
  pendingUpdateIds: readonly string[];
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  state: RemoteDocumentSyncAttemptState;
  submitted: SubmittedSyncAttempt;
  sync: RemoteDocumentSyncPass;
}): Promise<RemoteDocumentSyncAttemptOutcome> {
  const { submitted, sync, state } = input;
  if (sync.stillCurrent?.() === false || submitted === "cancelled") {
    return { kind: "complete", result: null };
  }
  if (submitted === "retry") {
    assertRawContinuationCanRetry(
      sync.historyVerification,
      state.pullContinuation,
    );
    return retryRemoteSyncAttempt(sync, state.pullContinuation);
  }
  if (submitted === "blocked") {
    abandonBlockedSync(sync);
    return { kind: "complete", result: null };
  }
  if (submitted === "stop") {
    sync.onSyncAbandoned?.("the sync submit failed terminally");
    return { kind: "complete", result: null };
  }
  if (submitted.kind === "retry_with_projection") {
    assertRawContinuationCanRetry(
      sync.historyVerification,
      state.pullContinuation,
    );
    return {
      kind: "retry",
      nextWriterProjection: submitted.writerProjection,
      pullContinuation: await invalidatePullCursor(
        sync,
        state.pullContinuation,
      ),
    };
  }
  if (submitted.kind !== "completed") {
    return recoveryOutcome(sync, submitted);
  }
  const result = await resolveSubmittedDocumentSyncResult({
    materializedPlan: input.materializedPlan,
    pendingUpdateIds: input.pendingUpdateIds,
    pullComplete: submitted.pullComplete,
    recoveryPendingUpdatesById: state.recoveryPendingUpdatesById,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    response: submitted.response,
    sync,
    writerProjection: input.materializedPlan.writerProjection,
  });
  return {
    kind: "complete",
    result: sync.stillCurrent?.() === false ? null : result,
  };
}

async function runRemoteDocumentSyncAttempt(input: {
  attempt: number;
  canRetryStaleCarriedEpoch: boolean;
  maxAttempts: number;
  pendingUpdateIds: readonly string[];
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  state: RemoteDocumentSyncAttemptState;
  sync: RemoteDocumentSyncPass;
}): Promise<RemoteDocumentSyncAttemptOutcome> {
  if (input.sync.stillCurrent?.() === false) {
    return { kind: "complete", result: null };
  }
  const blocksQueuedWrites = failureBlocksQueuedWrites({
    pendingUpdates: input.state.pendingUpdates,
    recoveryPendingUpdateCount: input.state.recoveryPendingUpdatesById.size,
  });
  const writerProjection = await resolveAttemptProjection(
    input.sync,
    blocksQueuedWrites,
    input.state.reusableWriterProjection,
  );
  if (input.sync.stillCurrent?.() === false || !writerProjection) {
    return { kind: "complete", result: null };
  }
  const planned = await planDocumentSyncAttempt({
    // The pass stays the same object: per-pass repair state is keyed on it
    // (see syncContainerRekeyPreparation.ts).
    localVersionVector: recoveryLocalVersionVector(
      input.sync.localVersionVector,
      input.state.recoveryPendingUpdatesById,
    ),
    pendingUpdates: input.state.pendingUpdates,
    // A lowered version asks for updates the cursor would skip.
    processedThroughUpdateId:
      input.state.recoveryPendingUpdatesById.size === 0
        ? input.sync.processedThroughUpdateId
        : undefined,
    pullContinuation: input.state.pullContinuation,
    sync: input.sync,
    failureBlocksQueuedWrites: blocksQueuedWrites,
    writerProjection,
  });
  if (planned === "retry") {
    return retryRemoteSyncAttempt(input.sync, input.state.pullContinuation);
  }
  if (!planned || input.sync.stillCurrent?.() === false) {
    return { kind: "complete", result: null };
  }
  const [materializedPlan] = planned;
  const submitted = await submitPlannedSyncAttempt({
    attempt: input.attempt,
    canRetryStaleCarriedEpoch: input.canRetryStaleCarriedEpoch,
    materializedPlan,
    maxAttempts: input.maxAttempts,
    pendingUpdates: recoverablePendingUpdates(
      input.state.pendingUpdates,
      materializedPlan,
    ),
    pullContinuation: input.state.pullContinuation,
    sync: input.sync,
    failureBlocksQueuedWrites: blocksQueuedWrites,
  });
  return resolveSubmittedAttemptOutcome({
    materializedPlan,
    pendingUpdateIds: input.pendingUpdateIds,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    state: input.state,
    submitted,
    sync: input.sync,
  });
}

async function syncRemoteDocumentInternal(
  input: RemoteDocumentSyncPass,
): Promise<SyncRemoteDocumentResult | null> {
  if (input.stillCurrent?.() === false) return null;
  const resolveProjectionUserKey = resolveRemoteSyncProjectionUserKey(input);
  const maxAttempts = 3;
  let pendingUpdates = input.pendingUpdates ?? [];
  const pendingUpdateIds = pendingUpdates.map((update) => update.id);
  let recoveryPendingUpdatesById = new Map<string, PendingUpdateRecord>();
  const persistedSync = await preparePersistedDocumentSync(
    input,
    resolveProjectionUserKey,
  );
  if (input.stillCurrent?.() === false) return null;
  if (persistedSync.kind === "completed") return persistedSync.result;
  let pullContinuation = persistedSync.pullContinuation;
  let reusableWriterProjection = persistedSync.reusableWriterProjection;
  let canRetryStaleCarriedEpoch = true;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const outcome = await runRemoteDocumentSyncAttempt({
      attempt,
      canRetryStaleCarriedEpoch,
      maxAttempts,
      pendingUpdateIds,
      resolveProjectionUserKey,
      state: {
        pendingUpdates,
        pullContinuation,
        recoveryPendingUpdatesById,
        reusableWriterProjection,
      },
      sync: input,
    });
    reusableWriterProjection = null;
    if (outcome.kind === "complete") return outcome.result;
    if (outcome.kind === "retry") {
      reusableWriterProjection = outcome.nextWriterProjection ?? null;
      canRetryStaleCarriedEpoch &&= reusableWriterProjection === null;
      pullContinuation = outcome.pullContinuation;
      if (input.stillCurrent?.() === false) return null;
      continue;
    }
    recoveryPendingUpdatesById = outcome.updates;
    pendingUpdates = [];
  }
  return abandonAfterRetryableConflicts(input);
}

/**
 * Builds this call's one pass object and hands it to every attempt, so the
 * per-pass repair state keyed on it spans exactly this call. Throws when the
 * collaborators carry no encapsulation secret key.
 */
export async function syncRemoteDocument(
  remote: RemoteDocumentCollaborators,
  input: SyncRemoteDocumentRequest,
): Promise<SyncRemoteDocumentResult | null> {
  if (!remote.encapsulationSecretKey) {
    throw new Error("Remote document sync requires an encapsulation key");
  }
  try {
    return await syncRemoteDocumentInternal({
      ...input,
      apiClient: remote.api,
      execSql: remote.execSql,
      isRemoteSyncBlocked: remote.isRemoteSyncBlocked,
      onRemoteDocumentDeleted: createVerifiedRemoteDocumentDeletionHandler({
        apiClient: remote.api,
        execSql: remote.execSql,
        expectedOrganizationId: input.author.organizationId,
        onVerifiedDeletion: ({ commitPurgeProof, documentId }) => {
          if (input.stillCurrent?.() === false) return;
          if (!input.onRemoteDocumentDeleted) {
            throw new KeyingVerificationError(
              "missing_dependency",
              "Remote document deletion requires atomic local teardown",
            );
          }
          return input.onRemoteDocumentDeleted({
            commitPurgeProof,
            documentId,
          });
        },
        resolveProjectionUserKey: input.resolveProjectionUserKey,
        stillCurrent: input.stillCurrent,
        warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      }),
      targetSecretKey: remote.encapsulationSecretKey,
    });
  } catch (error) {
    if (isProjectionVerificationCancelledError(error)) return null;
    if (
      input.stillCurrent?.() !== false &&
      isDocumentSyncUpdateIsolationError(error)
    ) {
      await input.onIncomingUpdateIsolationFailure?.(error);
    }
    throw error;
  }
}
