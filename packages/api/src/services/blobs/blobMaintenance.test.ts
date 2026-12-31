import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { blobAuditObjects } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { readBlobObjectText } from "../../../test/helpers/blobs/blobObjectStore";
import {
  cleanupBlobMaintenanceRows,
  createFailingDeleteRuntime,
  loadBlobAuditStatus,
  loadRemainingStageRows,
  MAINTENANCE_HOUR_MS,
  runBlobMaintenanceCapturingError,
  seedExpiredBlobStage,
  seedPrunedPendingAuditBlob,
  seedReclaimableBlob,
} from "../../../test/helpers/blobs/maintenanceFixtures";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import {
  reclaimDereferencedBlobs,
  runBlobMaintenance,
} from "./blobMaintenance";

const GRACE_PERIOD_MS = 24 * MAINTENANCE_HOUR_MS;

async function preparePoisonedRetryPair(input: {
  readonly poisonBytes: string;
  readonly secondBytes: string;
}) {
  let poisonKey = "";
  const runtime = createFailingDeleteRuntime(
    (key) => key === poisonKey,
    "permanent object-store rejection",
  );
  const poison = await seedReclaimableBlob(runtime, {
    bytes: input.poisonBytes,
  });
  poisonKey = poison.storageKey;

  await expect(
    reclaimDereferencedBlobs(runtime, {
      gracePeriodMs: GRACE_PERIOD_MS,
      limit: 1,
    }),
  ).rejects.toThrow("permanent object-store rejection");
  await db
    .update(blobAuditObjects)
    .set({
      objectDeleteAttemptedAt: new Date(Date.now() - MAINTENANCE_HOUR_MS),
    })
    .where(eq(blobAuditObjects.blobId, poison.blobId));

  const second = await seedReclaimableBlob(runtime, {
    bytes: input.secondBytes,
  });
  await expect(
    reclaimDereferencedBlobs(runtime, {
      gracePeriodMs: GRACE_PERIOD_MS,
      limit: 1,
    }),
  ).rejects.toThrow("permanent object-store rejection");

  return { poison, runtime, second };
}

test("reclaimDereferencedBlobs deletes the reclaimed object-store bytes after commit", async () => {
  const runtime = createServiceTestRuntime();
  const seeded = await seedReclaimableBlob(runtime, {
    bytes: "reclaimable-bytes",
  });

  const summary = await reclaimDereferencedBlobs(runtime, {
    gracePeriodMs: GRACE_PERIOD_MS,
  });

  expect(summary.reclaimedCount).toBeGreaterThanOrEqual(1);
  expect(summary.deletedObjectCount).toBeGreaterThanOrEqual(1);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, seeded.storageKey),
  ).toBeNull();
  const auditObject = await loadBlobAuditStatus(seeded.blobId);
  expect(auditObject?.liveStorageKey).toBeNull();
  expect(auditObject?.prunedAt).toBeInstanceOf(Date);
  expect(auditObject?.objectDeletedAt).toBeInstanceOf(Date);
});

test("failed object deletion remains durable and a later sweep records completion", async () => {
  let shouldFailDeletion = true;
  const runtime = createFailingDeleteRuntime(() => {
    if (!shouldFailDeletion) return false;
    shouldFailDeletion = false;
    return true;
  }, "object store unavailable");
  const seeded = await seedReclaimableBlob(runtime, {
    bytes: "retryable-reclaim-bytes",
  });
  const expiredStage = await seedExpiredBlobStage(runtime);

  const maintenanceError = await runBlobMaintenanceCapturingError(runtime, {
    dereferencedBlobs: { gracePeriodMs: GRACE_PERIOD_MS },
    expiredStages: { now: new Date("2000-01-02T00:00:00.000Z") },
  });
  expect(maintenanceError).toBeInstanceOf(AggregateError);
  expect(maintenanceError).toMatchObject({
    message: "Blob maintenance failed",
  });
  expect(
    await readBlobObjectText(runtime.blobObjectStore, seeded.storageKey),
  ).toBe(seeded.bytes);
  expect(await loadRemainingStageRows(expiredStage.stageId)).toEqual([]);
  const pending = await loadBlobAuditStatus(seeded.blobId);
  expect(pending?.liveStorageKey).toBe(seeded.storageKey);
  expect(pending?.objectDeleteAttemptedAt).toBeInstanceOf(Date);
  expect(pending?.prunedAt).toBeInstanceOf(Date);
  expect(pending?.objectDeletedAt).toBeNull();

  const second = await reclaimDereferencedBlobs(runtime, {
    gracePeriodMs: GRACE_PERIOD_MS,
  });
  expect(second.reclaimedCount).toBe(0);
  expect(second.deletedObjectCount).toBeGreaterThanOrEqual(1);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, seeded.storageKey),
  ).toBeNull();
  const completed = await loadBlobAuditStatus(seeded.blobId);
  expect(completed?.liveStorageKey).toBeNull();
  expect(completed?.objectDeletedAt).toBeInstanceOf(Date);
});

test("a sweep acknowledges an object deleted before its database acknowledgement", async () => {
  const runtime = createServiceTestRuntime();
  const seeded = await seedPrunedPendingAuditBlob(runtime, {
    bytes: "deleted-before-acknowledgement",
    deleteAttemptedAgeHours: 1,
    prunedAgeHours: 2,
  });

  // Simulate the crash window after the object store accepted the delete but
  // before recordBlobObjectDeleted committed its acknowledgement.
  await runtime.blobObjectStore.deleteObject(seeded.storageKey);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, seeded.storageKey),
  ).toBeNull();

  const summary = await reclaimDereferencedBlobs(runtime, {
    gracePeriodMs: GRACE_PERIOD_MS,
  });

  expect(summary.reclaimedCount).toBe(0);
  expect(summary.deletedObjectCount).toBeGreaterThanOrEqual(1);
  const completed = await loadBlobAuditStatus(seeded.blobId);
  expect(completed?.liveStorageKey).toBeNull();
  expect(completed?.objectDeleteAttemptedAt).toBeInstanceOf(Date);
  expect(completed?.objectDeletedAt).toBeInstanceOf(Date);
});

test("a poison deletion does not starve newly pending object work", async () => {
  const {
    poison,
    runtime,
    second: healthy,
  } = await preparePoisonedRetryPair({
    poisonBytes: "poison-reclaim-bytes",
    secondBytes: "healthy-reclaim-bytes",
  });
  expect(
    await readBlobObjectText(runtime.blobObjectStore, healthy.storageKey),
  ).toBe(healthy.bytes);

  const third = await reclaimDereferencedBlobs(runtime, {
    gracePeriodMs: GRACE_PERIOD_MS,
    limit: 1,
  });
  expect(third.deletedObjectCount).toBe(1);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, healthy.storageKey),
  ).toBeNull();
  expect(
    await readBlobObjectText(runtime.blobObjectStore, poison.storageKey),
  ).toBe(poison.bytes);
  await cleanupBlobMaintenanceRows([poison.blobId]);
});

test("continuously arriving object work does not starve a due retry", async () => {
  const { poison, runtime, second } = await preparePoisonedRetryPair({
    poisonBytes: "retry-must-get-capacity",
    secondBytes: "new-work-waits-for-due-retry",
  });
  expect(
    await readBlobObjectText(runtime.blobObjectStore, poison.storageKey),
  ).toBe(poison.bytes);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, second.storageKey),
  ).toBe(second.bytes);
  await cleanupBlobMaintenanceRows([poison.blobId, second.blobId]);
});

test("a corrupt reclaim candidate does not block the durable deletion queue", async () => {
  const runtime = createServiceTestRuntime();
  const pending = await seedPrunedPendingAuditBlob(runtime, {
    bytes: "already-pruned-pending-bytes",
  });
  const corrupt = await seedReclaimableBlob(runtime, {
    bytes: "corrupt-audit-metadata-bytes",
    corruptAuditSha256: "mismatched-audit-digest",
    upload: false,
  });

  await expect(
    reclaimDereferencedBlobs(runtime, { gracePeriodMs: GRACE_PERIOD_MS }),
  ).rejects.toThrow("audit metadata does not match live storage");
  expect(
    await readBlobObjectText(runtime.blobObjectStore, pending.storageKey),
  ).toBeNull();
  const completed = await loadBlobAuditStatus(pending.blobId);
  expect(completed?.liveStorageKey).toBeNull();
  expect(completed?.objectDeletedAt).toBeInstanceOf(Date);
  await cleanupBlobMaintenanceRows([corrupt.blobId], {
    includeLiveBlobs: true,
  });
});

test("a corrupt reclaim candidate does not block expired stage cleanup", async () => {
  const runtime = createServiceTestRuntime();
  const corrupt = await seedReclaimableBlob(runtime, {
    bytes: "corrupt-candidate-before-stage-cleanup",
    corruptAuditSha256: "mismatched-audit-digest",
    upload: false,
  });
  const expiredStage = await seedExpiredBlobStage(runtime, {
    sha256: "stage-digest",
  });

  await expect(
    runBlobMaintenance(runtime, {
      dereferencedBlobs: { gracePeriodMs: GRACE_PERIOD_MS },
      expiredStages: { now: new Date("2000-01-02T00:00:00.000Z") },
    }),
  ).rejects.toThrow("Blob maintenance failed");
  expect(await loadRemainingStageRows(expiredStage.stageId)).toEqual([]);
  await cleanupBlobMaintenanceRows([corrupt.blobId], {
    includeLiveBlobs: true,
  });
});
