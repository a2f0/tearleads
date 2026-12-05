import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import type { MaterializedContainerRekeyPlan } from "../../../data/containers/shared/types";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import type { RemoteDocumentSyncPass } from "../sync/remoteDocumentSyncPass";
import { DocumentSyncPreparationRequiredError } from "../syncFailures/syncRepairAbandon";
import { extractDocumentDekLogApi } from "../syncPlan/syncHistoricalContentKeys";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";
import { buildAutomaticContainerRekeys } from "./syncAutomaticContainerRekeys";
import { requiresStandaloneAncestorRepairs } from "./syncContainerRekeyPreparation";
import { applyDocumentSyncContainerRekeys } from "./syncContainerRekeyProjection";
import { computeInlineRekeyCommitId } from "./syncRekeyCommit";

/** Plan only: standalone server repairs belong to the outer sync attempt. */
export async function buildRemoteDocumentSyncPlan(input: {
  preparedRekeys?: readonly MaterializedContainerRekeyPlan[] | undefined;
  /** The version the request advertises; defaults to the sync's live one. */
  localVersionVector?: string | null | undefined;
  minLsn?: string | undefined;
  pendingUpdates: readonly PendingUpdateRecord[];
  processedThroughUpdateId?: string | undefined;
  pullCursor?: string | undefined;
  projection: DocumentWriterProjectionResponse;
  sync: RemoteDocumentSyncPass;
}) {
  // Repairing this document's own container moves its key target hash, which
  // marks the content-key bundle stale. Only a pass that can build a rotation
  // snapshot is able to heal that; rotation settlement deliberately cannot
  // (`syncRequest.ts` omits the builder for `allowRecoveryBaseline: false`), so
  // repairing there would trade a classified "ancestor repair required" failure
  // for an unhealable bundle — after a standalone prefix may already have been
  // committed. Such a pass is left to fail as it did before automatic repair.
  const canHealStaleBundle = input.sync.buildRotationSnapshot !== undefined;
  let automaticPlans = input.preparedRekeys;
  if (
    input.pendingUpdates.length &&
    !input.sync.buildContainerRekeys &&
    canHealStaleBundle &&
    automaticPlans === undefined
  ) {
    const batch = await buildAutomaticContainerRekeys(
      input.sync,
      input.projection,
    );
    if (
      batch.hasMore ||
      (batch.plans.length > 0 && requiresStandaloneAncestorRepairs(input.sync))
    ) {
      throw new DocumentSyncPreparationRequiredError();
    }
    automaticPlans = batch.plans;
  }
  const rekeyPlans =
    input.pendingUpdates.length && input.sync.buildContainerRekeys
      ? await input.sync.buildContainerRekeys(input.projection, {
          persistVerificationCheckpoints: false,
        })
      : automaticPlans;
  const writerProjection = rekeyPlans?.length
    ? await applyDocumentSyncContainerRekeys({
        plans: rekeyPlans,
        writerProjection: input.projection,
      })
    : input.projection;
  let inlineRekeyCommitId: string | undefined;
  if (rekeyPlans?.length) {
    const headPendingUpdate = input.pendingUpdates[0];
    if (!headPendingUpdate) {
      throw new Error("Document inline rekey pending queue is empty");
    }
    inlineRekeyCommitId = await computeInlineRekeyCommitId({
      headPendingUpdateId: headPendingUpdate.id,
      projection: input.projection,
    });
  }
  return buildMaterializedDocumentSyncPlan({
    author: input.sync.author,
    baselineStageApi: input.sync.apiClient,
    buildRotationSnapshot: input.sync.buildRotationSnapshot,
    containerRekeys: rekeyPlans?.map(({ plan }) => plan.request),
    dekLogApi: extractDocumentDekLogApi(input.sync.apiClient),
    execSql: input.sync.execSql,
    historyMode: input.sync.historyMode,
    inlineRekeyCommitId,
    localVersionVector:
      input.localVersionVector === undefined
        ? input.sync.localVersionVector
        : input.localVersionVector,
    maxPageUpdates: input.sync.maxPageUpdates,
    minLsn: input.minLsn,
    onSyncTrace: input.sync.onSyncTrace,
    pendingUpdates: input.pendingUpdates,
    persistVerificationCheckpoints: rekeyPlans?.length ? false : undefined,
    processedThroughUpdateId: input.processedThroughUpdateId,
    pullCursor: input.pullCursor,
    rotationBaselineSegmentSizes: input.sync.rotationBaselineSegmentSizes,
    signedAt: input.sync.signedAt,
    targetSecretKey: input.sync.targetSecretKey,
    writerProjection,
    ...projectionVerificationOptions(input.sync),
  });
}
