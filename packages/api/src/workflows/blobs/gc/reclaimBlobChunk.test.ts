import { expect, test } from "bun:test";
import { type ApiDatabase, db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentKeyEpochs,
  blobs,
} from "@tearleads/api-shared/schema";
import { eq, inArray } from "drizzle-orm";
import {
  cleanupGcBlobRows,
  corruptBlobAuditDigest,
  createTransactionProbe,
  existingBlobIds,
  GC_GRACE_PERIOD_MS,
  GC_HOUR_MS,
  gcStorageKeyFor,
  insertDereferencedBlobBatch,
  loadBlobAuditRows,
} from "../../../../test/helpers/blobWorkflows/gcFixtures";
import { runReclaimDereferencedBlobsWorkflow } from "./reclaimDereferencedBlobs";

function runChunkReclaim(
  database: ApiDatabase,
  blobIds: readonly string[],
  now: Date,
) {
  return runReclaimDereferencedBlobsWorkflow(database, {
    blobIds: [...blobIds],
    gracePeriodMs: GC_GRACE_PERIOD_MS,
    now,
  });
}

test("one chunk revives, reclaims, and fails its candidates independently", async () => {
  const now = new Date();
  const [revivedId, corruptId, firstId, secondId] =
    await insertDereferencedBlobBatch(now, 4);
  if (!revivedId || !corruptId || !firstId || !secondId) {
    throw new Error("Missing fixture blob");
  }
  const blobIds = [revivedId, corruptId, firstId, secondId];
  await db.insert(attachmentBindings).values([
    {
      blobId: revivedId,
      documentId: crypto.randomUUID(),
      id: crypto.randomUUID(),
      slotId: "slot_chunk_revive",
    },
    {
      blobId: firstId,
      detachedAt: new Date(now.getTime() - 48 * GC_HOUR_MS),
      documentId: crypto.randomUUID(),
      id: crypto.randomUUID(),
      slotId: "slot_chunk_detached",
    },
  ]);
  await db
    .insert(blobContentKeyEpochs)
    .values({ blobId: firstId, contentKeyEpoch: 1, targetHash: "target" });
  await corruptBlobAuditDigest(corruptId);
  const probe = createTransactionProbe();

  try {
    await expect(runChunkReclaim(probe.database, blobIds, now)).rejects.toThrow(
      `Blob reclamation encountered 1 failure(s): Blob ${corruptId} audit metadata does not match live storage`,
    );

    expect(probe.calls()).toBe(1);
    expect(await existingBlobIds(blobIds)).toEqual(
      [revivedId, corruptId].toSorted(),
    );
    const blobRows = await db
      .select({
        dereferencedAt: blobs.dereferencedAt,
        id: blobs.id,
        reclaimAttemptedAt: blobs.reclaimAttemptedAt,
      })
      .from(blobs)
      .where(inArray(blobs.id, [revivedId, corruptId]));
    expect(blobRows.find((row) => row.id === revivedId)).toMatchObject({
      dereferencedAt: null,
      reclaimAttemptedAt: null,
    });
    expect(blobRows.find((row) => row.id === corruptId)).toMatchObject({
      reclaimAttemptedAt: now,
    });
    const auditRows = await loadBlobAuditRows(blobIds);
    for (const blobId of [firstId, secondId]) {
      const auditRow = auditRows.find((row) => row.blobId === blobId);
      expect(auditRow?.liveStorageKey).toBe(gcStorageKeyFor(blobId));
      expect(auditRow?.prunedAt).toBeInstanceOf(Date);
    }
    for (const blobId of [revivedId, corruptId]) {
      expect(auditRows.find((row) => row.blobId === blobId)?.prunedAt).toBe(
        null,
      );
    }
    const bindingRows = await db
      .select({ blobId: attachmentBindings.blobId })
      .from(attachmentBindings)
      .where(inArray(attachmentBindings.blobId, blobIds));
    expect(bindingRows).toEqual([{ blobId: revivedId }]);
    expect(
      await db
        .select({ id: blobContentKeyEpochs.id })
        .from(blobContentKeyEpochs)
        .where(eq(blobContentKeyEpochs.blobId, firstId)),
    ).toEqual([]);
  } finally {
    await cleanupGcBlobRows(blobIds, { includeBindings: true });
  }
});

test("a failed chunk transaction retries each candidate alone", async () => {
  const now = new Date();
  const blobIds = await insertDereferencedBlobBatch(now, 3);
  const [firstId, failingId, lastId] = blobIds;
  if (!firstId || !failingId || !lastId) {
    throw new Error("Missing fixture blob");
  }
  // The chunk transaction and then the middle candidate's own transaction.
  const probe = createTransactionProbe(new Set([1, 3]));

  try {
    await expect(runChunkReclaim(probe.database, blobIds, now)).rejects.toThrow(
      "Blob reclamation encountered 1 failure(s): injected transaction 3",
    );

    expect(probe.calls()).toBe(4);
    expect(await existingBlobIds(blobIds)).toEqual([failingId]);
    const [deferred] = await db
      .select({ reclaimAttemptedAt: blobs.reclaimAttemptedAt })
      .from(blobs)
      .where(eq(blobs.id, failingId));
    expect(deferred?.reclaimAttemptedAt).toEqual(now);
  } finally {
    await cleanupGcBlobRows(blobIds, { includeBindings: true });
  }
});

test("a chunk failure the per-blob retries absorb is not reported", async () => {
  const now = new Date();
  const blobIds = await insertDereferencedBlobBatch(now, 2);
  const probe = createTransactionProbe(new Set([1]));

  try {
    const result = await runChunkReclaim(probe.database, blobIds, now);

    expect(result).toEqual({ reclaimedBlobIds: blobIds, revivedBlobIds: [] });
    expect(probe.calls()).toBe(3);
    expect(await existingBlobIds(blobIds)).toEqual([]);
  } finally {
    await cleanupGcBlobRows(blobIds, { includeBindings: true });
  }
});
