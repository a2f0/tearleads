import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobAuditObjects,
  blobContentKeyEpochs,
  blobs,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  blobRowExists,
  cleanupGcBlobRows,
  expectReclaimAuditMismatch,
  GC_GRACE_PERIOD_MS,
  GC_HOUR_MS,
  gcStorageKeyFor,
  insertDereferencedBlob,
} from "../../../../test/helpers/blobWorkflows/gcFixtures";
import { runReclaimDereferencedBlobsWorkflow } from "./reclaimDereferencedBlobs";

test("reclaims an unreferenced blob dereferenced past the grace period", async () => {
  const blobId = await insertDereferencedBlob({
    dereferencedAt: new Date(Date.now() - 48 * GC_HOUR_MS),
  });

  const result = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
  });

  expect(result.reclaimedBlobIds).toContain(blobId);
  expect(await blobRowExists(blobId)).toBe(false);
  const [auditObject] = await db
    .select({
      liveStorageKey: blobAuditObjects.liveStorageKey,
      objectDeletedAt: blobAuditObjects.objectDeletedAt,
      prunedAt: blobAuditObjects.prunedAt,
    })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, blobId));
  expect(auditObject?.liveStorageKey).toBe(gcStorageKeyFor(blobId));
  expect(auditObject?.objectDeletedAt).toBeNull();
  expect(auditObject?.prunedAt).toBeInstanceOf(Date);
});

test("does not reclaim a blob still within the grace period", async () => {
  const blobId = await insertDereferencedBlob({
    dereferencedAt: new Date(Date.now() - 1 * GC_HOUR_MS),
  });

  const result = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
  });

  expect(result.reclaimedBlobIds).not.toContain(blobId);
  expect(await blobRowExists(blobId)).toBe(true);
});

test("fails closed when required audit deletion state is missing", async () => {
  const blobId = crypto.randomUUID();
  await db.insert(blobs).values({
    byteLength: 1,
    dereferencedAt: new Date(Date.now() - 48 * GC_HOUR_MS),
    id: blobId,
    sha256: `sha256:${blobId}`,
    storageKey: gcStorageKeyFor(blobId),
  });

  await expectReclaimAuditMismatch({});
  expect(await blobRowExists(blobId)).toBe(true);
  await db.delete(blobs).where(eq(blobs.id, blobId));
});

test("a corrupt first candidate does not block later healthy reclamation", async () => {
  const corruptBlobId = await insertDereferencedBlob({
    corruptAudit: true,
    dereferencedAt: new Date(Date.now() - 49 * GC_HOUR_MS),
  });
  const healthyBlobId = await insertDereferencedBlob({
    dereferencedAt: new Date(Date.now() - 48 * GC_HOUR_MS),
  });

  await expectReclaimAuditMismatch({});
  expect(await blobRowExists(corruptBlobId)).toBe(true);
  expect(await blobRowExists(healthyBlobId)).toBe(false);
  const [healthyAudit] = await db
    .select({ prunedAt: blobAuditObjects.prunedAt })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, healthyBlobId));
  expect(healthyAudit?.prunedAt).toBeInstanceOf(Date);
  await cleanupGcBlobRows([corruptBlobId]);
});

test("a corrupt bounded candidate rotates behind healthy work", async () => {
  const now = new Date();
  const corruptDereferencedAt = new Date(now.getTime() - 49 * GC_HOUR_MS);
  const corruptBlobId = await insertDereferencedBlob({
    corruptAudit: true,
    dereferencedAt: corruptDereferencedAt,
  });
  const healthyBlobId = await insertDereferencedBlob({
    dereferencedAt: new Date(now.getTime() - 48 * GC_HOUR_MS),
  });

  await expectReclaimAuditMismatch({ limit: 1, now });
  const [rotated] = await db
    .select({
      dereferencedAt: blobs.dereferencedAt,
      reclaimAttemptedAt: blobs.reclaimAttemptedAt,
    })
    .from(blobs)
    .where(eq(blobs.id, corruptBlobId));
  expect(rotated?.dereferencedAt).toEqual(corruptDereferencedAt);
  expect(rotated?.reclaimAttemptedAt).toEqual(now);

  const result = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
    limit: 1,
    now,
  });
  expect(result.reclaimedBlobIds).toEqual([healthyBlobId]);
  expect(await blobRowExists(corruptBlobId)).toBe(true);
  await cleanupGcBlobRows([corruptBlobId]);
});

test("revives a dereferenced blob that a binding re-references", async () => {
  const blobId = await insertDereferencedBlob({
    dereferencedAt: new Date(Date.now() - 48 * GC_HOUR_MS),
  });
  // A bind re-referenced the blob after purge soft-deleted it.
  await db.insert(attachmentBindings).values({
    id: crypto.randomUUID(),
    documentId: crypto.randomUUID(),
    slotId: "slot_revive",
    blobId,
  });

  const result = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
  });

  expect(result.revivedBlobIds).toContain(blobId);
  expect(result.reclaimedBlobIds).not.toContain(blobId);
  const [row] = await db
    .select({ dereferencedAt: blobs.dereferencedAt })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  expect(row?.dereferencedAt).toBeNull();
});

test("detached bindings preserve audit history without keeping bytes live", async () => {
  const dereferencedAt = new Date(Date.now() - 48 * GC_HOUR_MS);
  const blobId = await insertDereferencedBlob({ dereferencedAt });
  await db.insert(attachmentBindings).values({
    id: crypto.randomUUID(),
    documentId: crypto.randomUUID(),
    slotId: "slot_detached_history",
    blobId,
    detachedAt: dereferencedAt,
  });

  const result = await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
  });

  expect(result.reclaimedBlobIds).toContain(blobId);
  expect(await blobRowExists(blobId)).toBe(false);
  const bindings = await db
    .select({ id: attachmentBindings.id })
    .from(attachmentBindings)
    .where(eq(attachmentBindings.blobId, blobId));
  expect(bindings).toHaveLength(0);
  const [auditObject] = await db
    .select({ blobId: blobAuditObjects.blobId })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, blobId));
  expect(auditObject?.blobId).toBe(blobId);
});

test("reclaims a blob's content-key epoch rows", async () => {
  const blobId = await insertDereferencedBlob({
    dereferencedAt: new Date(Date.now() - 48 * GC_HOUR_MS),
  });
  await db.insert(blobContentKeyEpochs).values({
    blobId,
    contentKeyEpoch: 1,
    targetHash: `target:${blobId}`,
  });

  await runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
  });

  const epochRows = await db
    .select({ id: blobContentKeyEpochs.id })
    .from(blobContentKeyEpochs)
    .where(eq(blobContentKeyEpochs.blobId, blobId));
  expect(epochRows).toHaveLength(0);
});
