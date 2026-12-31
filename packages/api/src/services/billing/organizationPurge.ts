import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { publishBestEffort } from "../../utils/publishBestEffort";
import {
  finalizeOrganizationPurge,
  type OrganizationPurgeInput,
  purgeClaimedOrganizationRemoteData,
} from "../../workflows/billing/purge/organizationPurge";
import { organizationPurgeBatches } from "../../workflows/billing/purge/organizationPurgeBatches";
import {
  claimOrganizationForPurge,
  listOrganizationPurgeCandidates,
  normalizeOrganizationPurgeLimit,
  type OrganizationPurgeClaim,
  renewOrganizationPurgeClaim,
} from "../../workflows/billing/purge/organizationPurgeCandidates";
import { reclaimDereferencedBlobs } from "../blobs/blobMaintenance";
import { cleanupExpiredBlobStages } from "../blobs/multipartStage";
import type { ApiServiceRuntime } from "../runtime";

interface OrganizationPurgeSummary {
  readonly claimed: number;
  readonly failed: number;
  readonly purged: number;
}

function createLeaseGuard(input: {
  readonly claim: OrganizationPurgeClaim;
  readonly clock: () => Date;
  readonly runtime: ApiServiceRuntime;
}) {
  return async () => {
    if (
      !(await renewOrganizationPurgeClaim(
        input.runtime.db,
        input.claim,
        input.clock(),
      ))
    ) {
      throw new Error(
        `Organization purge lease lost for ${input.claim.organizationId}`,
      );
    }
  };
}

// Realtime publishes have no timeout of their own, so a stalled hub would
// otherwise stall this purge, and every purge queued behind it, on a lossy
// hint. Sockets a skipped invalidation misses lose the purged containers on
// their next periodic re-verification instead.
const PURGE_NOTIFICATION_TIMEOUT_MS = 5_000;

interface OrganizationPurgeOptions {
  readonly notificationTimeoutMs?: number;
}

async function settlesBefore(work: Promise<unknown>, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(
        () => resolve(false),
        Math.max(0, deadline - Date.now()),
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

// The purge deletes container rows without any container mutation, so nothing
// else tells a live socket its subscription now names a nonexistent container.
// Publish the same per-container invalidation a delete route would, within one
// bounded stage: once the deadline passes the remaining batches are skipped.
async function publishPurgedContainerAccessChanges(
  publish: (event: PublishedRealtimeEvent) => Promise<void>,
  containerIds: readonly string[],
  timeoutMs = PURGE_NOTIFICATION_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (const batch of organizationPurgeBatches(containerIds)) {
    const settled = await settlesBefore(
      Promise.all(
        batch.map((containerId) =>
          publishBestEffort(
            publish,
            { type: "access_changed", containerId },
            "organization purge container invalidation",
          ),
        ),
      ),
      deadline,
    );
    if (settled) continue;
    const error = new Error(
      `Organization purge container invalidations abandoned after ${timeoutMs}ms`,
    );
    console.error(error.message);
    reportBackgroundFailure(error, "billing.purge-invalidate");
    return;
  }
}

async function purgeClaimRemoteData(
  runtime: ApiServiceRuntime,
  input: {
    readonly claim: OrganizationPurgeClaim;
    readonly clock: () => Date;
    readonly now: Date;
  },
  options: OrganizationPurgeOptions,
): Promise<void> {
  const { claim, clock, now } = input;
  const purged = await purgeClaimedOrganizationRemoteData({
    claim,
    db: runtime.db,
    leaseNow: clock(),
    now,
  });
  if (!purged) return;
  const { blobIds } = purged;
  await publishPurgedContainerAccessChanges(
    runtime.eventPublisher.publish,
    purged.liveContainerIds,
    options.notificationTimeoutMs,
  );
  const assertObjectDeletionLease = createLeaseGuard({
    claim,
    clock,
    runtime,
  });
  while (true) {
    const stages = await cleanupExpiredBlobStages(
      runtime,
      {
        organizationId: claim.organizationId,
        now,
      },
      { assertObjectDeletionLease },
    );
    if (stages.failedStages > 0) {
      throw new AggregateError(
        stages.failures,
        "Organization staged blob cleanup failed",
      );
    }
    if (stages.scannedStages === 0) break;
  }
  for (const batch of organizationPurgeBatches(blobIds)) {
    await assertObjectDeletionLease();
    await reclaimDereferencedBlobs(
      runtime,
      {
        blobIds: batch,
        gracePeriodMs: 0,
        limit: batch.length,
        now,
      },
      { assertObjectDeletionLease },
    );
  }
}

async function processOrganizationPurgeCandidate(
  runtime: ApiServiceRuntime,
  input: {
    readonly clock: () => Date;
    readonly now: Date;
    readonly organizationId: string;
  },
  options: OrganizationPurgeOptions,
): Promise<{
  readonly claimed: boolean;
  readonly failed: boolean;
  readonly purged: boolean;
}> {
  const claim = await claimOrganizationForPurge(
    runtime.db,
    input.organizationId,
    input.clock(),
  );
  if (!claim) {
    return { claimed: false, failed: false, purged: false };
  }
  try {
    await purgeClaimRemoteData(
      runtime,
      { claim, clock: input.clock, now: input.now },
      options,
    );
  } catch (error) {
    console.error(
      `Organization purge failed for ${claim.organizationId}:`,
      error,
    );
    reportBackgroundFailure(error, "billing.purge");
    return { claimed: true, failed: true, purged: false };
  }
  try {
    await createLeaseGuard({ claim, clock: input.clock, runtime })();
    const purged = await finalizeOrganizationPurge({
      claim,
      db: runtime.db,
      now: input.now,
    });
    return { claimed: true, failed: false, purged };
  } catch (error) {
    console.error(
      `Organization purge finalization failed for ${claim.organizationId}:`,
      error,
    );
    reportBackgroundFailure(error, "billing.purge-finalize");
    return { claimed: true, failed: true, purged: false };
  }
}

export async function runOrganizationPurgeMaintenance(
  runtime: ApiServiceRuntime,
  input: OrganizationPurgeInput = {},
  options: OrganizationPurgeOptions = {},
): Promise<OrganizationPurgeSummary> {
  const maintenanceStartedAt = Date.now();
  const now = input.now ?? new Date();
  const limit = normalizeOrganizationPurgeLimit(input.limit);
  const candidates = input.organizationIds
    ? input.organizationIds.slice(0, limit)
    : await listOrganizationPurgeCandidates(runtime.db, { limit, now });
  const clock = () =>
    new Date(now.getTime() + Math.max(0, Date.now() - maintenanceStartedAt));
  let claimed = 0;
  let failed = 0;
  let purged = 0;
  for (const organizationId of candidates) {
    const outcome = await processOrganizationPurgeCandidate(
      runtime,
      { clock, now, organizationId },
      options,
    );
    if (outcome.claimed) claimed += 1;
    if (outcome.failed) failed += 1;
    if (outcome.purged) purged += 1;
  }
  return { claimed, failed, purged };
}
