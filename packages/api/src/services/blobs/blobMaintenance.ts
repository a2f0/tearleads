import {
  listPendingBlobObjectDeletions,
  recordBlobObjectDeleted,
  recordBlobObjectDeletionAttempt,
} from "../../workflows/blobs/gc/pendingBlobObjectDeletion";
import {
  type ReclaimDereferencedBlobsInput,
  runReclaimDereferencedBlobsWorkflow,
} from "../../workflows/blobs/gc/reclaimDereferencedBlobs";
import { assertBlobStorageKeyOrganization } from "../../workflows/blobs/storageKeys";
import type { ApiServiceRuntime } from "../runtime";
import {
  type CleanupExpiredBlobStagesInput,
  cleanupExpiredBlobStages,
} from "./multipartStage";

// Bound concurrent object-store deletions so a large sweep (up to the workflow's
// 1000-blob cap) cannot exhaust sockets / the connection pool or trip provider
// rate limits.
const OBJECT_DELETE_CONCURRENCY = 16;

interface ReclaimDereferencedBlobsSummary {
  readonly reclaimedCount: number;
  readonly revivedCount: number;
  readonly deletedObjectCount: number;
}

interface ReclaimDereferencedBlobsHooks {
  readonly assertObjectDeletionLease: () => Promise<void>;
}

async function drainPendingBlobObjectDeletions(
  runtime: ApiServiceRuntime,
  input: ReclaimDereferencedBlobsInput,
  hooks?: ReclaimDereferencedBlobsHooks,
) {
  let deletedObjectCount = 0;
  const failures: unknown[] = [];
  const pendingDeletions = await listPendingBlobObjectDeletions(runtime.db, {
    ...(input.blobIds === undefined ? {} : { blobIds: input.blobIds }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
  for (
    let start = 0;
    start < pendingDeletions.length;
    start += OBJECT_DELETE_CONCURRENCY
  ) {
    const batch = pendingDeletions.slice(
      start,
      start + OBJECT_DELETE_CONCURRENCY,
    );
    await hooks?.assertObjectDeletionLease();
    await Promise.all(
      batch.map(async (pending) => {
        try {
          const shouldAttempt = await recordBlobObjectDeletionAttempt(
            runtime.db,
            pending,
          );
          if (!shouldAttempt) {
            return;
          }
          assertBlobStorageKeyOrganization(
            pending.storageKey,
            pending.organizationId,
          );
          await runtime.blobObjectStore.deleteObject(pending.storageKey);
          await recordBlobObjectDeleted(runtime.db, pending);
          deletedObjectCount += 1;
        } catch (error) {
          // The audit row still retains the storage key, so the next sweep
          // retries both an object-store failure and a lost DB acknowledgement.
          failures.push(error);
        }
      }),
    );
    await hooks?.assertObjectDeletionLease();
  }

  return { deletedObjectCount, failures };
}

// Reclaims blobs soft-deleted past the grace period. The workflow prunes live
// database state and persists each storage key on its audit row; this service
// drains durable work even when a separate reclaim candidate fails validation.
// A failed object deletion or crash before acknowledgement remains retryable.
export async function reclaimDereferencedBlobs(
  runtime: ApiServiceRuntime,
  input: ReclaimDereferencedBlobsInput = {},
  hooks?: ReclaimDereferencedBlobsHooks,
): Promise<ReclaimDereferencedBlobsSummary> {
  const reclaimAttempt = await runReclaimDereferencedBlobsWorkflow(
    runtime.db,
    input,
  ).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ error, ok: false as const }),
  );
  const deletionSummary = await drainPendingBlobObjectDeletions(
    runtime,
    input,
    hooks,
  );
  if (!reclaimAttempt.ok || deletionSummary.failures.length > 0) {
    const failures = [
      ...(reclaimAttempt.ok ? [] : [reclaimAttempt.error]),
      ...deletionSummary.failures,
    ];
    const firstFailure = failures[0];
    const detail =
      firstFailure instanceof Error ? `: ${firstFailure.message}` : "";
    throw new AggregateError(
      failures,
      `Blob reclamation encountered ${failures.length} failure(s)${detail}`,
    );
  }

  return {
    reclaimedCount: reclaimAttempt.result.reclaimedBlobIds.length,
    revivedCount: reclaimAttempt.result.revivedBlobIds.length,
    deletedObjectCount: deletionSummary.deletedObjectCount,
  };
}

interface BlobMaintenanceInput {
  readonly dereferencedBlobs?: ReclaimDereferencedBlobsInput;
  readonly expiredStages?: CleanupExpiredBlobStagesInput;
}

interface BlobMaintenanceSummary {
  readonly dereferencedBlobs: ReclaimDereferencedBlobsSummary;
  readonly expiredStages: Awaited<ReturnType<typeof cleanupExpiredBlobStages>>;
}

// One entrypoint for scheduled blob storage reclamation: reclaim dereferenced
// committed blobs and clean up expired stage uploads. The deployed trigger is
// the Worker's hourly Cron Trigger (worker/maintenance.ts); scripts/blobGc.ts
// runs it on demand.
function expiredStageFailures(
  failedStageCount: number,
  stageFailures: readonly unknown[],
): AggregateError {
  const [firstStageFailure] = stageFailures;
  const detail =
    firstStageFailure instanceof Error ? `: ${firstStageFailure.message}` : "";
  return new AggregateError(
    stageFailures,
    `Expired blob stage cleanup encountered ${failedStageCount} failure(s)${detail}`,
  );
}

const MAX_EXPIRED_STAGE_CLEANUP_BATCHES = 10;

async function drainExpiredBlobStages(
  runtime: ApiServiceRuntime,
  input: CleanupExpiredBlobStagesInput | undefined,
): Promise<Awaited<ReturnType<typeof cleanupExpiredBlobStages>>> {
  const batchLimit = input?.limit ?? 100;
  let abortedMultipartUploads = 0;
  let deletedMultipartObjects = 0;
  let deletedStages = 0;
  let failedStages = 0;
  let scannedStages = 0;
  const failures: unknown[] = [];
  for (let batch = 0; batch < MAX_EXPIRED_STAGE_CLEANUP_BATCHES; batch += 1) {
    const result = await cleanupExpiredBlobStages(runtime, input);
    abortedMultipartUploads += result.abortedMultipartUploads;
    deletedMultipartObjects += result.deletedMultipartObjects;
    deletedStages += result.deletedStages;
    failedStages += result.failedStages;
    scannedStages += result.scannedStages;
    failures.push(...result.failures);
    if (
      result.failedStages > 0 ||
      result.scannedStages === 0 ||
      result.scannedStages < batchLimit
    ) {
      break;
    }
  }
  return {
    abortedMultipartUploads,
    deletedMultipartObjects,
    deletedStages,
    failedStages,
    failures,
    scannedStages,
  };
}

export async function runBlobMaintenance(
  runtime: ApiServiceRuntime,
  input: BlobMaintenanceInput = {},
): Promise<BlobMaintenanceSummary> {
  const dereferencedAttempt = await reclaimDereferencedBlobs(
    runtime,
    input.dereferencedBlobs,
  ).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ error, ok: false as const }),
  );
  const expiredStageAttempt = await drainExpiredBlobStages(
    runtime,
    input.expiredStages,
  ).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ error, ok: false as const }),
  );
  const failedStageCount = expiredStageAttempt.ok
    ? expiredStageAttempt.result.failedStages
    : 0;
  if (
    !dereferencedAttempt.ok ||
    !expiredStageAttempt.ok ||
    failedStageCount > 0
  ) {
    const failures: unknown[] = [];
    if (!dereferencedAttempt.ok) {
      failures.push(dereferencedAttempt.error);
    }
    if (!expiredStageAttempt.ok) {
      failures.push(expiredStageAttempt.error);
    }
    if (failedStageCount > 0) {
      failures.push(
        expiredStageFailures(
          failedStageCount,
          expiredStageAttempt.ok ? expiredStageAttempt.result.failures : [],
        ),
      );
    }
    throw new AggregateError(failures, "Blob maintenance failed");
  }

  return {
    dereferencedBlobs: dereferencedAttempt.result,
    expiredStages: expiredStageAttempt.result,
  };
}
