import type {
  DocumentSyncResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import type { BaselineGroupRun } from "../../../data/documents/shared/sync/baselineGroupMachine";
import type {
  MaterializedDocumentSyncPlan,
  SyncRemoteDocumentResult,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import {
  type ProjectionUserKeyResolver,
  verifyDocumentWriterProjectionAuthorization,
} from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { isKeyingVerificationError } from "../../../data/shared/securityIncidents";
import { refreshSyncAttemptWriterProjection } from "../syncFailures";
import { DocumentRawHistoryUnavailableError } from "../syncPlan/syncContentKeys";
import { extractDocumentDekLogApi } from "../syncPlan/syncHistoricalContentKeys";
import {
  hasDeferredPendingUpdatesAfterSubmit,
  responseAcceptedRecoveryBaseline,
} from "../syncPlan/syncPlanRequestBounds";
import { withPullCompletion } from "./pullOutcome";
import type { RemoteDocumentSyncPass } from "./remoteDocumentSyncPass";
import { syncRemoteDocumentResultFromResponse } from "./syncResponseResult";
import { traceHealed } from "./syncTrace";

type SubmittedDocumentSyncResultInput = {
  /** The run the request's pull cursor carried, if it had one. */
  baselineGroupRun: BaselineGroupRun | null;
  materializedPlan: MaterializedDocumentSyncPlan;
  pendingUpdateIds: readonly string[];
  pullComplete: boolean;
  recoveryPendingUpdatesById: ReadonlyMap<string, PendingUpdateRecord>;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  response: DocumentSyncResponse;
  sync: RemoteDocumentSyncPass;
  writerProjection: DocumentWriterProjectionResponse;
};

/** @internal Applies post-verification heal effects under the sync generation. */
export function applyAcceptedHealSideEffects(input: {
  documentId: string;
  evictWriterProjection?: ((documentId: string) => void) | undefined;
  materializedPlan: MaterializedDocumentSyncPlan;
  onSyncTrace: RemoteDocumentSyncPass["onSyncTrace"];
  response: DocumentSyncResponse;
  stillCurrent: RemoteDocumentSyncPass["stillCurrent"];
}): void {
  const acceptedHeal =
    (input.materializedPlan.rotationBaselineUpdateIds?.length ?? 0) > 0
      ? responseAcceptedRecoveryBaseline(input.materializedPlan, input.response)
      : input.response.acceptedOutgoingUpdateIds.length > 0;
  if (
    !input.materializedPlan.healedStaleContentKeyBundle ||
    !acceptedHeal ||
    input.stillCurrent?.() === false
  ) {
    return;
  }
  input.evictWriterProjection?.(input.documentId);
  if (input.stillCurrent?.() === false) {
    return;
  }
  traceHealed(input.onSyncTrace, {
    accepted: input.response.acceptedOutgoingUpdateIds.length,
    documentId: input.materializedPlan.plan.documentId,
    epoch: input.materializedPlan.plan.contentKeyEpoch,
  });
}

async function submittedDocumentSyncResult(
  input: SubmittedDocumentSyncResultInput,
): Promise<SyncRemoteDocumentResult> {
  const result = await syncRemoteDocumentResultFromResponse({
    ...projectionVerificationOptions(input.sync),
    baselineGroupRun: input.baselineGroupRun,
    dekLogApi: extractDocumentDekLogApi(input.sync.apiClient),
    execSql: input.sync.execSql,
    materializedPlan: input.materializedPlan,
    onTerminalSubmitFailure: input.sync.onTerminalSubmitFailure,
    recoveryPendingUpdatesById: input.recoveryPendingUpdatesById,
    rekeyPendingUpdate: input.sync.rekeyPendingUpdate,
    resolveWriterPublicKey: input.sync.resolveWriterPublicKey,
    response: input.response,
    stillCurrent: input.sync.stillCurrent,
    targetSecretKey: input.sync.targetSecretKey,
    validateIncomingUpdates: input.sync.validateIncomingUpdates,
    writerProjection: input.writerProjection,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
  });
  if (
    (input.materializedPlan.plan.request.containerRekeys?.length ?? 0) > 0 &&
    input.sync.stillCurrent?.() !== false
  ) {
    input.sync.apiClient.clearWriterProjectionCaches?.();
  }
  applyAcceptedHealSideEffects({
    documentId: input.sync.documentId,
    evictWriterProjection:
      input.sync.apiClient.evictDocumentWriterProjection?.bind(
        input.sync.apiClient,
      ),
    materializedPlan: input.materializedPlan,
    onSyncTrace: input.sync.onSyncTrace,
    response: input.response,
    stillCurrent: input.sync.stillCurrent,
  });
  return withPullCompletion(
    {
      ...result,
      hasDeferredPendingUpdates:
        input.sync.deferQueuedWrites === true
          ? false
          : (input.materializedPlan.plan.request.pullCursor !== undefined &&
              input.pendingUpdateIds.length > 0 &&
              result.exhaustedPendingUpdateCount === 0) ||
            hasDeferredPendingUpdatesAfterSubmit({
              acceptedRecoveryBaseline: result.acceptedRecoveryBaseline,
              exhaustedPendingUpdateCount: result.exhaustedPendingUpdateCount,
              pendingUpdateIds: input.pendingUpdateIds,
              rekeyedPendingUpdateIds: result.rekeyedPendingUpdateIds,
              settledPendingUpdateIds: result.settledPendingUpdateIds,
            }),
    },
    input.pullComplete,
  );
}

async function retrySubmittedResponseWithFreshProjection(
  input: SubmittedDocumentSyncResultInput,
  unavailableError: unknown,
  refreshAuthorization: boolean,
): Promise<SyncRemoteDocumentResult | null> {
  const writerProjection = await refreshSyncAttemptWriterProjection({
    apiClient: input.sync.apiClient,
    documentId: input.sync.documentId,
    onRemoteDocumentDeleted: input.sync.onRemoteDocumentDeleted,
    onSyncAbandoned: input.sync.onSyncAbandoned,
    onSyncTrace: input.sync.onSyncTrace,
    onTerminalFailure: input.sync.onReadOnlyProjectionFailure,
    stillCurrent: input.sync.stillCurrent,
    unavailableError,
  });
  if (!writerProjection) return null;
  const materializedPlan = refreshAuthorization
    ? {
        ...input.materializedPlan,
        plan: {
          ...input.materializedPlan.plan,
          documentWriterAuthorization:
            await verifyDocumentWriterProjectionAuthorization({
              execSql: input.sync.execSql,
              openPrincipalPolicyBundleReader,
              projection: writerProjection,
              resolveUserKey: input.resolveProjectionUserKey,
              stillCurrent: input.sync.stillCurrent,
              warmReferencedPrincipalPolicies:
                input.sync.warmReferencedPrincipalPolicies,
            }),
        },
      }
    : input.materializedPlan;
  // Keep the submitted request, keys, and response frozen. Only refreshed,
  // verified evidence may be added; this retry never resubmits outgoing edits.
  return submittedDocumentSyncResult({
    ...input,
    materializedPlan,
    writerProjection,
  });
}

export async function resolveSubmittedDocumentSyncResult(
  input: SubmittedDocumentSyncResultInput,
): Promise<SyncRemoteDocumentResult | null> {
  try {
    return await submittedDocumentSyncResult(input);
  } catch (error) {
    const missingDependency =
      isKeyingVerificationError(error) && error.code === "missing_dependency";
    if (
      !missingDependency &&
      (input.sync.historyMode !== "raw" ||
        !(error instanceof DocumentRawHistoryUnavailableError))
    ) {
      throw error;
    }
    return retrySubmittedResponseWithFreshProjection(
      input,
      error,
      missingDependency,
    );
  }
}
