import { expect, setSystemTime, test } from "bun:test";
import {
  type DatabaseTransaction,
  db,
  getDefaultApiDatabaseKind,
} from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobAuditObjects,
  blobs,
} from "@tearleads/api-shared/schema";
import { eq, sql } from "drizzle-orm";
import {
  blobRowExists,
  cleanupGcBlobRows,
  corruptBlobAuditDigest,
  expectReclaimAuditMismatch,
  GC_GRACE_PERIOD_MS,
  GC_HOUR_MS,
  insertDereferencedBlob,
  readDatabaseWallClock,
} from "../../../../test/helpers/blobWorkflows/gcFixtures";
import { runWithHeldTransactionLock } from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../../test/helpers/postgresConcurrency";
import { lockBlobMutationRows } from "../mutations/blobMutationLocks";
import {
  deferFailedBlobReclaim,
  runReclaimDereferencedBlobsWorkflow,
} from "./reclaimDereferencedBlobs";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "uses the database clock for the default cutoff under API host skew",
  async () => {
    const actualNow = new Date();
    const blobId = await insertDereferencedBlob({ dereferencedAt: actualNow });

    setSystemTime(new Date(actualNow.getTime() + 48 * GC_HOUR_MS));
    try {
      const result = await runReclaimDereferencedBlobsWorkflow(db, {
        gracePeriodMs: GC_GRACE_PERIOD_MS,
      });

      expect(result.reclaimedBlobIds).not.toContain(blobId);
      expect(await blobRowExists(blobId)).toBe(true);
    } finally {
      setSystemTime();
      await cleanupGcBlobRows([blobId]);
    }
  },
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a PostgreSQL timestamp with microseconds rotates after reclaim failure",
  async () => {
    const retryAt = new Date();
    const blobId = await insertDereferencedBlob({
      dereferencedAt: new Date(retryAt.getTime() - 49 * GC_HOUR_MS),
    });
    try {
      await db
        .update(blobs)
        .set({ dereferencedAt: sql`now() - interval '49 hours'` })
        .where(eq(blobs.id, blobId));
      const [before] = await db
        .select({ dereferencedAt: blobs.dereferencedAt })
        .from(blobs)
        .where(eq(blobs.id, blobId));
      await corruptBlobAuditDigest(blobId);

      await expectReclaimAuditMismatch({ limit: 1, now: retryAt });
      const [rotated] = await db
        .select({
          dereferencedAt: blobs.dereferencedAt,
          reclaimAttemptedAt: blobs.reclaimAttemptedAt,
        })
        .from(blobs)
        .where(eq(blobs.id, blobId));
      expect(rotated?.dereferencedAt).toEqual(before?.dereferencedAt);
      expect(rotated?.reclaimAttemptedAt).toEqual(retryAt);
    } finally {
      await cleanupGcBlobRows([blobId]);
    }
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a late overlapping sweep cannot move a newer retry marker backward",
  async () => {
    const olderSweepAt = new Date("2026-08-22T00:00:00.000Z");
    const newerSweepAt = new Date("2026-08-22T01:00:00.000Z");
    const blobId = await insertDereferencedBlob({
      dereferencedAt: new Date("2026-08-20T00:00:00.000Z"),
    });

    const olderSweepDelay = Promise.withResolvers<void>();
    const olderSweep = (async () => {
      await olderSweepDelay.promise;
      await deferFailedBlobReclaim(db, {
        blobId,
        cutoff: olderSweepAt,
        retryAt: olderSweepAt,
      });
    })();

    try {
      await deferFailedBlobReclaim(db, {
        blobId,
        cutoff: newerSweepAt,
        retryAt: newerSweepAt,
      });
      olderSweepDelay.resolve();
      await olderSweep;

      const [row] = await db
        .select({ reclaimAttemptedAt: blobs.reclaimAttemptedAt })
        .from(blobs)
        .where(eq(blobs.id, blobId));
      expect(row?.reclaimAttemptedAt).toEqual(newerSweepAt);
    } finally {
      olderSweepDelay.resolve();
      await olderSweep.catch(() => undefined);
      await cleanupGcBlobRows([blobId]);
    }
  },
  30_000,
);

async function runReclaimBehindHeldBlobLock(input: {
  readonly beforeCommit?: (tx: DatabaseTransaction) => Promise<void>;
  readonly blobId: string;
  readonly now: Date;
  readonly onBlocked?: () => Promise<void>;
}) {
  return runWithHeldTransactionLock({
    acquireLock: (tx) =>
      lockBlobMutationRows({ blobIds: [input.blobId], executor: tx }),
    ...(input.beforeCommit ? { beforeCommit: input.beforeCommit } : {}),
    ...(input.onBlocked ? { onBlocked: input.onBlocked } : {}),
    runContender: () =>
      runReclaimDereferencedBlobsWorkflow(db, {
        gracePeriodMs: GC_GRACE_PERIOD_MS,
        now: input.now,
      }),
  });
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a fresh re-detach after selection restarts the grace period",
  async () => {
    const now = new Date();
    const blobId = await insertDereferencedBlob({
      dereferencedAt: new Date(now.getTime() - 48 * GC_HOUR_MS),
    });

    try {
      const { result, settledWhileHeld } = await runReclaimBehindHeldBlobLock({
        beforeCommit: async (tx) => {
          await tx
            .update(blobs)
            .set({ dereferencedAt: now })
            .where(eq(blobs.id, blobId));
        },
        blobId,
        now,
      });
      expect(settledWhileHeld).toBe(false);
      expect(result.reclaimedBlobIds).not.toContain(blobId);
      expect(await blobRowExists(blobId)).toBe(true);
    } finally {
      await cleanupGcBlobRows([blobId]);
    }
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "starts the prune audit timestamp after a delayed row lock",
  async () => {
    const sweepStartedAt = new Date();
    const blobId = await insertDereferencedBlob({
      dereferencedAt: new Date(sweepStartedAt.getTime() - 48 * GC_HOUR_MS),
    });

    try {
      let releaseClock = new Date(0);
      const { result, settledWhileHeld } = await runReclaimBehindHeldBlobLock({
        blobId,
        now: sweepStartedAt,
        onBlocked: async () => {
          releaseClock = await readDatabaseWallClock();
        },
      });
      expect(settledWhileHeld).toBe(false);
      expect(result.reclaimedBlobIds).toContain(blobId);

      const [auditObject] = await db
        .select({ prunedAt: blobAuditObjects.prunedAt })
        .from(blobAuditObjects)
        .where(eq(blobAuditObjects.blobId, blobId));
      expect(
        auditObject?.prunedAt?.getTime() ?? Number.NEGATIVE_INFINITY,
      ).toBeGreaterThanOrEqual(releaseClock.getTime());
    } finally {
      await cleanupGcBlobRows([blobId]);
    }
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a chunk reads bindings committed while it waited for its locks",
  async () => {
    const now = new Date();
    const [lowerId, higherId] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
    ].toSorted();
    if (!lowerId || !higherId) {
      throw new Error("Missing fixture blob");
    }
    for (const id of [lowerId, higherId]) {
      await insertDereferencedBlob({
        dereferencedAt: new Date(now.getTime() - 48 * GC_HOUR_MS),
        id,
      });
    }
    // The chunk locks the lower id, then waits here for the higher one while
    // this transaction makes it actively referenced again.
    const holder = await holdPostgresLock(async (tx) => {
      await lockBlobMutationRows({ blobIds: [higherId], executor: tx });
      await tx.insert(attachmentBindings).values({
        blobId: higherId,
        documentId: crypto.randomUUID(),
        id: crypto.randomUUID(),
        slotId: "slot_chunk_lock_wait",
      });
    });
    const reclaim = runReclaimDereferencedBlobsWorkflow(db, {
      blobIds: [lowerId, higherId],
      gracePeriodMs: GC_GRACE_PERIOD_MS,
      now,
    });

    try {
      await waitForPostgresLockWait({
        blockerPid: holder.backendPid,
        queryFragment: "blobs",
      });
      await holder.release();
      const result = await reclaim;

      expect(result).toEqual({
        reclaimedBlobIds: [lowerId],
        revivedBlobIds: [higherId],
      });
      expect(await blobRowExists(lowerId)).toBe(false);
      const [revived] = await db
        .select({ dereferencedAt: blobs.dereferencedAt })
        .from(blobs)
        .where(eq(blobs.id, higherId));
      expect(revived).toEqual({ dereferencedAt: null });
      expect(
        await db
          .select({ blobId: attachmentBindings.blobId })
          .from(attachmentBindings)
          .where(eq(attachmentBindings.blobId, higherId)),
      ).toEqual([{ blobId: higherId }]);
    } finally {
      await holder.release();
      await reclaim.catch(() => undefined);
      await cleanupGcBlobRows([lowerId, higherId], { includeBindings: true });
    }
  },
  30_000,
);
