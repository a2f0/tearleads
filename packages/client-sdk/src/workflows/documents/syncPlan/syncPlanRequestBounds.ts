import { limitDocumentSyncRequestBytes } from "../../../data/documents/shared/sync/documentSyncOutgoingBatch";
import type { MaterializedDocumentSyncPlan } from "../../../data/documents/shared/sync/documentSyncTypes";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";

interface SyncPlanMaterial {
  readonly contentKey: Uint8Array;
  readonly healedStaleContentKeyBundle: boolean;
}

export function boundDocumentSyncPlanRequest(
  plan: MaterializedDocumentSyncPlan["plan"],
): MaterializedDocumentSyncPlan["plan"] {
  const request = limitDocumentSyncRequestBytes(plan.request);
  return request === plan.request ? plan : { ...plan, request };
}

export function materializedDocumentSyncPlan(
  material: SyncPlanMaterial,
  plan: MaterializedDocumentSyncPlan["plan"],
  writerProjection: MaterializedDocumentSyncPlan["writerProjection"],
): MaterializedDocumentSyncPlan {
  return {
    contentKey: material.contentKey,
    healedStaleContentKeyBundle: material.healedStaleContentKeyBundle,
    plan,
    writerProjection,
  };
}

export function recoverablePendingUpdates(
  pendingUpdates: readonly PendingUpdateRecord[],
  materializedPlan: MaterializedDocumentSyncPlan,
): PendingUpdateRecord[] {
  const submittedIds = new Set(
    materializedPlan.plan.request.outgoingUpdates.map((update) => update.id),
  );
  return pendingUpdates.filter((update) => submittedIds.has(update.id));
}

export function hasDeferredPendingUpdatesAfterSubmit(input: {
  exhaustedPendingUpdateCount: number;
  pendingUpdateIds: readonly string[];
  rekeyedPendingUpdateIds: readonly string[];
  settledPendingUpdateIds: readonly string[];
}): boolean {
  if (input.exhaustedPendingUpdateCount > 0) {
    return false;
  }

  const madeDurableProgress =
    input.settledPendingUpdateIds.length > 0 ||
    input.rekeyedPendingUpdateIds.length > 0;
  if (!madeDurableProgress) {
    return false;
  }

  const settledPendingUpdateIds = new Set(input.settledPendingUpdateIds);
  return (
    input.rekeyedPendingUpdateIds.length > 0 ||
    input.pendingUpdateIds.some(
      (updateId) => !settledPendingUpdateIds.has(updateId),
    )
  );
}
