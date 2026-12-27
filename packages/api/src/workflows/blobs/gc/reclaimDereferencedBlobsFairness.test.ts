import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { blobs } from "@tearleads/api-shared/schema";
import { inArray } from "drizzle-orm";
import {
  cleanupGcBlobRows,
  expectReclaimAuditMismatch,
  GC_GRACE_PERIOD_MS,
  GC_HOUR_MS,
  insertDereferencedBlob,
  repairBlobAuditDigest,
} from "../../../../test/helpers/blobWorkflows/gcFixtures";
import { runReclaimDereferencedBlobsWorkflow } from "./reclaimDereferencedBlobs";

async function seedCorruptRetryCandidate(firstNow: Date): Promise<string> {
  const retryBlobId = await insertDereferencedBlob({
    corruptAudit: true,
    dereferencedAt: new Date(firstNow.getTime() - 49 * GC_HOUR_MS),
  });
  await expectReclaimAuditMismatch({ limit: 1, now: firstNow });
  return retryBlobId;
}

async function seedGraceBoundaryArrival(at: Date): Promise<string> {
  return insertDereferencedBlob({
    dereferencedAt: new Date(at.getTime() - GC_GRACE_PERIOD_MS),
  });
}

test("a repaired retry receives reserved capacity beside new reclaim work", async () => {
  const firstNow = new Date("2026-08-22T00:00:00.000Z");
  const retryBlobId = await seedCorruptRetryCandidate(firstNow);
  await repairBlobAuditDigest(retryBlobId);

  const secondNow = new Date(firstNow.getTime() + GC_HOUR_MS);
  const newBlobIds = [
    await seedGraceBoundaryArrival(secondNow),
    await seedGraceBoundaryArrival(secondNow),
  ];

  const result = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
    limit: 2,
    now: secondNow,
  });

  expect(result.reclaimedBlobIds).toContain(retryBlobId);
  expect(result.reclaimedBlobIds).toHaveLength(2);
  const remainingNewRows = await db
    .select({ id: blobs.id })
    .from(blobs)
    .where(inArray(blobs.id, newBlobIds));
  expect(remainingNewRows).toHaveLength(1);
  await cleanupGcBlobRows(newBlobIds);
});

test("single-slot reclaim alternates retry and continuously arriving work", async () => {
  const firstNow = new Date("2026-08-22T00:00:00.000Z");
  const retryBlobId = await seedCorruptRetryCandidate(firstNow);

  const firstArrivalNow = new Date(firstNow.getTime() + GC_HOUR_MS);
  const firstArrivalId = await seedGraceBoundaryArrival(firstArrivalNow);
  await expectReclaimAuditMismatch({ limit: 1, now: firstArrivalNow });

  const secondArrivalNow = new Date(firstArrivalNow.getTime() + GC_HOUR_MS);
  const secondArrivalId = await seedGraceBoundaryArrival(secondArrivalNow);
  const newWorkResult = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
    limit: 1,
    now: secondArrivalNow,
  });
  expect(newWorkResult.reclaimedBlobIds).toEqual([firstArrivalId]);

  await repairBlobAuditDigest(retryBlobId);
  const thirdArrivalNow = new Date(secondArrivalNow.getTime() + GC_HOUR_MS);
  const thirdArrivalId = await seedGraceBoundaryArrival(thirdArrivalNow);
  const retryResult = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
    limit: 1,
    now: thirdArrivalNow,
  });
  expect(retryResult.reclaimedBlobIds).toEqual([retryBlobId]);
  await cleanupGcBlobRows([secondArrivalId, thirdArrivalId]);
});
