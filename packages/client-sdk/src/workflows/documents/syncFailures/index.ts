import {
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentSyncResponse,
  type DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  isUpstreamDeletedDocumentSyncFailure,
  submitDocumentSync,
} from "../../../data/documents/shared/responses";
import type {
  DocumentSyncApi,
  DocumentSyncPlan,
  MaterializedDocumentSyncPlan,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import {
  type PeerRefusal,
  peerRefusalOf,
} from "../../../data/documents/shared/sync/peerRefusalRecovery";
import {
  type DocumentSyncCommitLsnMode,
  type DocumentSyncPullContinuation,
  InvalidDocumentSyncPullContinuationError,
} from "../../../data/documents/shared/sync/syncPagination";
import type { DocumentSyncSubmitFailure } from "../../../data/documents/shared/sync/syncSubmitFailure";
import type { ReferencedPrincipalPolicyWarmer } from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import type { WorkflowRuntimeUtilInput } from "../../shared/runtimeInput";
import {
  type DocumentSyncTraceEmitter,
  traceProjectionFailed,
  traceSubmitFailed,
} from "../sync/syncTrace";
import { isRoutinePullHeld } from "./syncAbandon";
import {
  canRecoverDocumentUpdateIdConflict,
  canRetryDocumentSyncConflict,
  handleUpstreamDeletedDocumentSyncFailure,
  healAwaitsPull,
  type RemoteDocumentDeletionHandler,
  shouldRetrySyncWithFreshWriterProjection,
  type TerminalSubmitFailureHandler,
} from "./syncFailureClassification";
import { recoverDocumentSyncPolicyRepair } from "./syncPolicyRepair";

const REMOTE_DOCUMENT_DELETED = Symbol("remoteDocumentDeleted");

export function assertRawContinuationCanRetry(
  historyMode: "raw" | undefined,
  pullContinuation: DocumentSyncPullContinuation | undefined,
): void {
  if (historyMode === "raw" && pullContinuation !== undefined) {
    throw new InvalidDocumentSyncPullContinuationError(
      "Document raw-history continuation became stale",
    );
  }
}

type DocumentWriterProjectionResolution =
  | DocumentWriterProjectionResponse
  | typeof REMOTE_DOCUMENT_DELETED
  | null;

type FailedDocumentSyncAction =
  | "retry"
  | "stop"
  | {
      readonly kind: "recover_update_id_conflict";
      readonly recoveryPendingUpdatesById: Map<string, PendingUpdateRecord>;
    }
  | {
      readonly kind: "rebase_peer";
      /** Reported as terminal when the rebase finds nothing to cut. */
      readonly failure: DocumentSyncSubmitFailure;
      readonly refusal: PeerRefusal;
    };

const SUBMIT_FAILURE_TRACE_ACTIONS = {
  rebase_peer: "rebase-peer",
  recover_update_id_conflict: "recover-update-ids",
} as const;

type DocumentSyncAttemptSubmission =
  | {
      readonly kind: "completed";
      readonly pullComplete: boolean;
      readonly response: DocumentSyncResponse;
    }
  | FailedDocumentSyncAction
  | "cancelled"
  | "blocked";

async function resolveFailedDocumentSyncAction(
  input: Parameters<typeof classifyFailedDocumentSyncAction>[0] & {
    onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  },
): Promise<FailedDocumentSyncAction> {
  const action = await classifyFailedDocumentSyncAction(input);
  traceSubmitFailed(input.onSyncTrace, {
    action:
      action === "retry" || action === "stop"
        ? action
        : SUBMIT_FAILURE_TRACE_ACTIONS[action.kind],
    code: input.failure.code,
    documentId: input.documentId,
    status: input.failure.status,
  });
  return action;
}

async function classifyFailedDocumentSyncAction(input: {
  attempt: number;
  canRebaseOntoFreshPeer?: boolean | undefined;
  documentId: string;
  failure: DocumentSyncSubmitFailure;
  maxAttempts: number;
  onInlineRepairRefused?: (() => void) | undefined;
  onRemoteDocumentDeleted?: RemoteDocumentDeletionHandler | undefined;
  onTerminalSubmitFailure?: TerminalSubmitFailureHandler | undefined;
  pendingUpdates: readonly PendingUpdateRecord[];
  /** Answers a heal refused for coverage; see `RemoteDocumentSyncPass`. */
  pullBeforeHeal?: (() => boolean) | undefined;
  /** The refusal left a staged baseline that planning again answers. */
  replansStagedBaseline: boolean;
}): Promise<FailedDocumentSyncAction> {
  if (
    await handleUpstreamDeletedDocumentSyncFailure({
      documentId: input.documentId,
      failure: input.failure,
      onRemoteDocumentDeleted: input.onRemoteDocumentDeleted,
    })
  ) {
    return "stop";
  }

  if (
    canRetryDocumentSyncConflict({
      attempt: input.attempt,
      failure: input.failure,
      maxAttempts: input.maxAttempts,
    })
  ) {
    return "retry";
  }

  // The write rolled back whole. Its inline repairs would have stranded a
  // level above a directly granted container, and a flat rekey list cannot say
  // what each must carry: the retry commits them standalone instead.
  if (
    input.attempt < input.maxAttempts &&
    input.onInlineRepairRefused &&
    input.failure.code === DOCUMENT_SYNC_ERROR_CODES.descendantRekeysRequired
  ) {
    input.onInlineRepairRefused();
    return "retry";
  }

  if (input.attempt < input.maxAttempts && input.replansStagedBaseline) {
    return "retry";
  }

  if (
    canRecoverDocumentUpdateIdConflict({
      attempt: input.attempt,
      failure: input.failure,
      maxAttempts: input.maxAttempts,
      pendingUpdateCount: input.pendingUpdates.length,
    })
  ) {
    return {
      kind: "recover_update_id_conflict",
      recoveryPendingUpdatesById: new Map(
        input.pendingUpdates.map((update) => [update.id, update]),
      ),
    };
  }

  // Another user owns a peer this request extends, or it depends on an op
  // nobody committed. The pass hands the named frontiers to the host, which
  // rebases the record's unsent ops onto a fresh peer or relays ops the
  // server lost, and ends; the next pass sends the new queue. Ending spends
  // no retry, so the last attempt recovers too.
  const refusal = peerRefusalOf(input.failure);
  if (input.canRebaseOntoFreshPeer === true && refusal) {
    return { failure: input.failure, kind: "rebase_peer", refusal };
  }

  // The host pulls what its history lacks and heals again: nothing terminal.
  if (healAwaitsPull(input.failure, input.pullBeforeHeal)) return "stop";

  input.failure.report();
  await input.onTerminalSubmitFailure?.(input.failure);
  return "stop";
}

async function submitDocumentSyncAttempt(input: {
  apiClient: DocumentSyncApi;
  attempt: number;
  canRebaseOntoFreshPeer?: boolean | undefined;
  documentId: string;
  expectedCommitLsnMode?: DocumentSyncCommitLsnMode | undefined;
  maxAttempts: number;
  onInlineRepairRefused?: (() => void) | undefined;
  onRemoteDocumentDeleted?: RemoteDocumentDeletionHandler | undefined;
  onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  onTerminalSubmitFailure?: TerminalSubmitFailureHandler | undefined;
  pendingUpdates: readonly PendingUpdateRecord[];
  plan: DocumentSyncPlan;
  pullBeforeHeal?: (() => boolean) | undefined;
  /** Settles a staged baseline; true when planning again answers. */
  settleBaselineCommit?:
    | ((outcome: DocumentSyncSubmitFailure | { ok: true }) => Promise<boolean>)
    | undefined;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}): Promise<DocumentSyncAttemptSubmission> {
  if (input.stillCurrent?.() === false) return "cancelled";
  const submitted = await submitDocumentSync({
    apiClient: input.apiClient,
    expectedCommitLsnMode: input.expectedCommitLsnMode,
    plan: input.plan,
    stillCurrent: input.stillCurrent,
  });
  // Told first: a commit the server took must not leave its upload waiting.
  const replansStagedBaseline =
    (submitted &&
      (await input.settleBaselineCommit?.(
        submitted.ok ? { ok: true } : submitted,
      ))) ??
    false;
  if (input.stillCurrent?.() === false) return "cancelled";
  if (!submitted) {
    return "stop";
  }
  if (submitted.ok) {
    return {
      kind: "completed",
      pullComplete: submitted.pullComplete,
      response: submitted.response,
    };
  }

  await recoverDocumentSyncPolicyRepair({
    failure: submitted,
    plan: input.plan,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  if (input.stillCurrent?.() === false) return "cancelled";

  return resolveFailedDocumentSyncAction({
    attempt: input.attempt,
    canRebaseOntoFreshPeer: input.canRebaseOntoFreshPeer,
    documentId: input.documentId,
    failure: submitted,
    maxAttempts: input.maxAttempts,
    onInlineRepairRefused: input.onInlineRepairRefused,
    onRemoteDocumentDeleted: input.onRemoteDocumentDeleted,
    onSyncTrace: input.onSyncTrace,
    onTerminalSubmitFailure: input.onTerminalSubmitFailure,
    pendingUpdates: input.pendingUpdates,
    pullBeforeHeal: input.pullBeforeHeal,
    replansStagedBaseline,
  });
}

export async function submitDocumentSyncAttemptIfAllowed(
  input: Parameters<typeof submitDocumentSyncAttempt>[0] & {
    isRemoteSyncBlocked?: WorkflowRuntimeUtilInput["isRemoteSyncBlocked"];
    /** The pass's pull position, which decides whether a pause holds it. */
    pull?: Parameters<typeof isRoutinePullHeld>[0] | undefined;
    onOutgoingUpdatesMaterialized?:
      | ((updateIds: readonly string[]) => void)
      | undefined;
    failureBlocksQueuedWrites?: boolean | undefined;
  },
): Promise<DocumentSyncAttemptSubmission> {
  const {
    failureBlocksQueuedWrites,
    isRemoteSyncBlocked,
    pull,
    onOutgoingUpdatesMaterialized,
    ...submissionInput
  } = input;
  const hasRemoteWrites =
    input.plan.request.outgoingUpdates.length > 0 ||
    (input.plan.request.containerRekeys?.length ?? 0) > 0;
  const blocked = hasRemoteWrites
    ? isRemoteSyncBlocked?.(input.plan.organizationId)
    : isRoutinePullHeld(
        { ...pull, isRemoteSyncBlocked },
        input.plan.organizationId,
      );
  if (blocked) return "blocked";
  if (input.stillCurrent?.() === false) return "cancelled";

  onOutgoingUpdatesMaterialized?.(
    input.plan.request.outgoingUpdates.map(({ id }) => id),
  );

  return submitDocumentSyncAttempt({
    ...submissionInput,
    // A read-only pass carries no writes, so a terminal failure describes a
    // pull, not queued local data — recording it would flag the next local
    // edit as failed before it was ever attempted. A cursor continuation and
    // update-id recovery both submit an empty request while durable rows still
    // exist; a terminal 403 there IS what blocks the queued edits.
    onTerminalSubmitFailure:
      hasRemoteWrites || failureBlocksQueuedWrites
        ? submissionInput.onTerminalSubmitFailure
        : undefined,
  });
}

async function resolveDocumentSyncWriterProjection(input: {
  apiClient: DocumentSyncApi;
  documentId: string;
  onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  /**
   * Invoked when the projection fetch fails terminally. Write-bearing sync
   * passes persist this: without a writer projection their queued writes can
   * never submit, so the failure (e.g. a 403 after access revocation) is what
   * the write queue should surface.
   */
  onTerminalFailure?: TerminalSubmitFailureHandler | undefined;
  reusableWriterProjection: DocumentWriterProjectionResponse | null;
  stillCurrent?: (() => boolean) | undefined;
}): Promise<DocumentWriterProjectionResolution> {
  if (input.stillCurrent?.() === false) return null;
  if (input.reusableWriterProjection) {
    return input.reusableWriterProjection;
  }

  const result = await input.apiClient.getDocumentWriterProjectionResult(
    input.documentId,
    { reportErrors: false, stillCurrent: input.stillCurrent },
  );
  if (input.stillCurrent?.() === false) return null;
  if (result.ok) {
    return result.data;
  }
  if (isUpstreamDeletedDocumentSyncFailure(result)) {
    return REMOTE_DOCUMENT_DELETED;
  }
  traceProjectionFailed(input.onSyncTrace, {
    code: result.code,
    documentId: input.documentId,
    status: result.status,
  });
  result.report();
  await input.onTerminalFailure?.(result);
  return null;
}

export async function retrySyncPlan(input: {
  apiClient: DocumentSyncApi;
  buildWithProjection: (
    projection: DocumentWriterProjectionResponse,
  ) => Promise<MaterializedDocumentSyncPlan>;
  documentId: string;
  onRemoteDocumentDeleted?: RemoteDocumentDeletionHandler | undefined;
  onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  onTerminalFailure?: TerminalSubmitFailureHandler | undefined;
  stillCurrent?: (() => boolean) | undefined;
  writerProjection: DocumentWriterProjectionResponse;
}): Promise<
  | readonly [MaterializedDocumentSyncPlan, DocumentWriterProjectionResponse]
  | null
> {
  try {
    return [
      await input.buildWithProjection(input.writerProjection),
      input.writerProjection,
    ];
  } catch (error) {
    if (
      !input.apiClient.evictDocumentWriterProjection ||
      !shouldRetrySyncWithFreshWriterProjection(error)
    ) {
      throw error;
    }
  }
  if (input.stillCurrent?.() === false) return null;

  // Only this document's projection was stale; evict just it so unrelated
  // documents keep their warm cache instead of a global wipe.
  input.apiClient.evictDocumentWriterProjection?.(input.documentId);
  const writerProjection = await resolveDocumentSyncWriterProjection({
    apiClient: input.apiClient,
    documentId: input.documentId,
    onSyncTrace: input.onSyncTrace,
    onTerminalFailure: input.onTerminalFailure,
    reusableWriterProjection: null,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) return null;
  if (writerProjection === REMOTE_DOCUMENT_DELETED) {
    await input.onRemoteDocumentDeleted?.({ documentId: input.documentId });
    return null;
  }
  if (!writerProjection) {
    return null;
  }

  return [await input.buildWithProjection(writerProjection), writerProjection];
}

/**
 * Resolves the writer projection for one sync attempt, converting the two
 * unrecoverable outcomes into an abandoned (null) result with a named reason
 * so callers that turn a null sync into their own error can surface the real
 * cause.
 */
export async function resolveSyncAttemptWriterProjection(input: {
  apiClient: DocumentSyncApi;
  documentId: string;
  onRemoteDocumentDeleted?: RemoteDocumentDeletionHandler | undefined;
  onSyncAbandoned?: ((reason: string) => void) | undefined;
  onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  onTerminalFailure?: TerminalSubmitFailureHandler | undefined;
  reusableWriterProjection: DocumentWriterProjectionResponse | null;
  stillCurrent?: (() => boolean) | undefined;
}): Promise<DocumentWriterProjectionResponse | null> {
  const writerProjection = await resolveDocumentSyncWriterProjection(input);
  if (input.stillCurrent?.() === false) return null;
  if (writerProjection === REMOTE_DOCUMENT_DELETED) {
    await input.onRemoteDocumentDeleted?.({ documentId: input.documentId });
    if (input.stillCurrent?.() !== false) {
      input.onSyncAbandoned?.("the remote document was deleted");
    }
    return null;
  }
  if (!writerProjection) {
    input.onSyncAbandoned?.(
      "the document writer projection could not be fetched",
    );
    return null;
  }
  return writerProjection;
}

export async function refreshSyncAttemptWriterProjection(
  input: Omit<
    Parameters<typeof resolveSyncAttemptWriterProjection>[0],
    "reusableWriterProjection"
  > & { unavailableError?: unknown },
): Promise<DocumentWriterProjectionResponse | null> {
  const { onRemoteDocumentDeleted, unavailableError, ...resolutionInput } =
    input;
  if (input.stillCurrent?.() === false) return null;
  if (input.apiClient.evictDocumentWriterProjection) {
    input.apiClient.evictDocumentWriterProjection(input.documentId);
  } else {
    input.apiClient.clearWriterProjectionCaches?.();
  }
  let remoteDocumentDeleted = false;
  const writerProjection = await resolveSyncAttemptWriterProjection({
    ...resolutionInput,
    onRemoteDocumentDeleted: async (deleted) => {
      remoteDocumentDeleted = true;
      await onRemoteDocumentDeleted?.(deleted);
    },
    reusableWriterProjection: null,
  });
  if (
    !writerProjection &&
    unavailableError !== undefined &&
    !remoteDocumentDeleted &&
    input.stillCurrent?.() !== false
  ) {
    throw unavailableError;
  }
  return writerProjection;
}

export async function retrySyncPlanOrAbandon(input: {
  apiClient: DocumentSyncApi;
  buildWithProjection: (
    projection: DocumentWriterProjectionResponse,
  ) => Promise<MaterializedDocumentSyncPlan>;
  documentId: string;
  onRemoteDocumentDeleted?: RemoteDocumentDeletionHandler | undefined;
  onSyncAbandoned?: ((reason: string) => void) | undefined;
  onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  onTerminalFailure?: TerminalSubmitFailureHandler | undefined;
  stillCurrent?: (() => boolean) | undefined;
  writerProjection: DocumentWriterProjectionResponse;
}): Promise<
  | readonly [MaterializedDocumentSyncPlan, DocumentWriterProjectionResponse]
  | null
> {
  const planned = await retrySyncPlan(input);
  if (!planned && input.stillCurrent?.() !== false) {
    input.onSyncAbandoned?.(
      "a sync plan could not be built against the current projection",
    );
  }
  return planned;
}
