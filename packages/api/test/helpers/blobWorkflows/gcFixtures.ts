import { expect } from "bun:test";
import {
  type ApiDatabase,
  type DatabaseTransaction,
  db,
} from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobAuditObjects,
  blobs,
  documents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq, inArray, sql } from "drizzle-orm";
import { wallClockNowExpression } from "../../../src/utils/postgresSql";
import { runReclaimDereferencedBlobsWorkflow } from "../../../src/workflows/blobs/gc/reclaimDereferencedBlobs";
import { authenticate } from "../authenticate";
import {
  bindForTest,
  buildBind,
  buildDetach,
  detachForTest,
  stageBlob,
} from "../blobAttachmentKit";
import { bootstrapRoot, createDocument } from "../keyingWriterProjectionKit";
import { registerUser } from "../registerUser";

export const GC_ORGANIZATION_ID = "fd48148f-2bb0-420d-925a-7007d5c1c40f";
export const GC_HOUR_MS = 60 * 60 * 1000;
export const GC_GRACE_PERIOD_MS = 24 * GC_HOUR_MS;

export function gcStorageKeyFor(blobId: string): string {
  return `organizations/${GC_ORGANIZATION_ID}/blob-stages/${blobId}`;
}

export async function insertDereferencedBlob(input: {
  readonly corruptAudit?: boolean;
  readonly dereferencedAt: Date;
  readonly id?: string;
  readonly storageKey?: string;
}): Promise<string> {
  const id = input.id ?? crypto.randomUUID();
  const storageKey = input.storageKey ?? gcStorageKeyFor(id);
  await db.insert(blobs).values({
    byteLength: 1,
    dereferencedAt: input.dereferencedAt,
    id,
    sha256: `sha256:${id}`,
    storageKey,
  });
  await db.insert(blobAuditObjects).values({
    blobId: id,
    byteLength: 1,
    historicalBytesRetained: false,
    liveStorageKey: storageKey,
    organizationId: GC_ORGANIZATION_ID,
    retentionMode: "live_only",
    sha256: input.corruptAudit ? "mismatched-audit-digest" : `sha256:${id}`,
  });
  return id;
}

export async function insertDereferencedBlobBatch(
  now: Date,
  count: number,
): Promise<string[]> {
  const blobIds = Array.from({ length: count }, () => crypto.randomUUID());
  await db.insert(blobs).values(
    blobIds.map((id, index) => ({
      byteLength: 1,
      // Distinct ages keep the candidate order, and so the order of the
      // per-blob retries, deterministic.
      dereferencedAt: new Date(now.getTime() - 48 * GC_HOUR_MS - index),
      id,
      sha256: `sha256:${id}`,
      storageKey: gcStorageKeyFor(id),
    })),
  );
  await db.insert(blobAuditObjects).values(
    blobIds.map((id) => ({
      blobId: id,
      byteLength: 1,
      historicalBytesRetained: false,
      liveStorageKey: gcStorageKeyFor(id),
      organizationId: GC_ORGANIZATION_ID,
      retentionMode: "live_only" as const,
      sha256: `sha256:${id}`,
    })),
  );
  return blobIds.toReversed();
}

export async function insertPrunedAuditObject(
  input: { readonly blobId?: string; readonly prunedAt?: Date } = {},
): Promise<{ readonly blobId: string; readonly storageKey: string }> {
  const blobId = input.blobId ?? crypto.randomUUID();
  const storageKey = gcStorageKeyFor(blobId);
  await db.insert(blobAuditObjects).values({
    blobId,
    byteLength: 1,
    historicalBytesRetained: false,
    liveStorageKey: storageKey,
    organizationId: GC_ORGANIZATION_ID,
    prunedAt: input.prunedAt ?? new Date("2000-01-01T00:00:00.000Z"),
    retentionMode: "live_only",
    sha256: `sha256:${blobId}`,
  });
  return { blobId, storageKey };
}

export async function corruptBlobAuditDigest(blobId: string): Promise<void> {
  await db
    .update(blobAuditObjects)
    .set({ sha256: "mismatched-audit-digest" })
    .where(eq(blobAuditObjects.blobId, blobId));
}

export async function repairBlobAuditDigest(blobId: string): Promise<void> {
  await db
    .update(blobAuditObjects)
    .set({ sha256: `sha256:${blobId}` })
    .where(eq(blobAuditObjects.blobId, blobId));
}

export async function blobRowExists(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: blobs.id })
    .from(blobs)
    .where(eq(blobs.id, id));
  return rows.length > 0;
}

export async function existingBlobIds(
  blobIds: readonly string[],
): Promise<string[]> {
  const rows = await db
    .select({ id: blobs.id })
    .from(blobs)
    .where(inArray(blobs.id, [...blobIds]));
  return rows.map((row) => row.id).toSorted();
}

export async function cleanupGcBlobRows(
  blobIds: readonly string[],
  options: { readonly includeBindings?: boolean } = {},
): Promise<void> {
  if (blobIds.length === 0) return;
  await db.delete(blobs).where(inArray(blobs.id, [...blobIds]));
  await db
    .delete(blobAuditObjects)
    .where(inArray(blobAuditObjects.blobId, [...blobIds]));
  if (options.includeBindings) {
    await db
      .delete(attachmentBindings)
      .where(inArray(attachmentBindings.blobId, [...blobIds]));
  }
}

export async function readDatabaseWallClock(): Promise<Date> {
  const [row] = await db
    .select({ now: wallClockNowExpression().mapWith(blobs.createdAt) })
    .from(sql`(select 1) as database_clock`);
  if (!row) {
    throw new Error("Database wall clock query returned no row");
  }
  return row.now;
}

export async function expectReclaimAuditMismatch(options: {
  readonly gracePeriodMs?: number;
  readonly limit?: number;
  readonly now?: Date;
}): Promise<void> {
  await expect(
    runReclaimDereferencedBlobsWorkflow(db, {
      gracePeriodMs: options.gracePeriodMs ?? GC_GRACE_PERIOD_MS,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
  ).rejects.toThrow("audit metadata does not match live storage");
}

/** Counts transactions and fails the ones whose 1-based ordinal is listed. */
export function createTransactionProbe(
  failingCalls: ReadonlySet<number> = new Set(),
): {
  readonly calls: () => number;
  readonly database: ApiDatabase;
} {
  let calls = 0;
  return {
    calls: () => calls,
    database: {
      delete: db.delete.bind(db),
      execute: db.execute.bind(db),
      insert: db.insert.bind(db),
      select: db.select.bind(db),
      transaction: (...args) => {
        calls += 1;
        if (failingCalls.has(calls)) {
          return Promise.reject(new Error(`injected transaction ${calls}`));
        }
        return db.transaction(...args);
      },
      update: db.update.bind(db),
    },
  };
}

export function settleBindOutcome(
  promise: Promise<unknown>,
): Promise<
  | { readonly kind: "fulfilled" }
  | { readonly error: unknown; readonly kind: "rejected" }
> {
  return promise.then(
    () => ({ kind: "fulfilled" as const }),
    (error: unknown) => ({ error, kind: "rejected" as const }),
  );
}

export async function loadBlobAuditRows(blobIds: readonly string[]) {
  return db
    .select({
      blobId: blobAuditObjects.blobId,
      liveStorageKey: blobAuditObjects.liveStorageKey,
      prunedAt: blobAuditObjects.prunedAt,
    })
    .from(blobAuditObjects)
    .where(inArray(blobAuditObjects.blobId, [...blobIds]));
}

export async function lockDocumentRowForUpdate(
  tx: DatabaseTransaction,
  documentId: string,
): Promise<void> {
  await tx
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1)
    .for("update");
}

export async function lockBlobAuditRowForUpdate(
  tx: DatabaseTransaction,
  blobId: string,
): Promise<void> {
  await tx
    .select({ blobId: blobAuditObjects.blobId })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, blobId))
    .limit(1)
    .for("update");
}

export async function createDereferencedBindRaceFixture() {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const document = await createDocument({ owner, root });
  const blobId = crypto.randomUUID();
  const initialBind = await buildBind({
    blobId,
    document,
    owner,
    root,
    slotId: "gc-race-initial",
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({
    blobId,
    owner,
    request: initialBind.request,
  });
  await detachForTest({
    binding: initialBind.binding,
    blobId,
    owner,
    request: await buildDetach({
      binding: initialBind.binding,
      document,
      owner,
      root,
    }),
  });

  const sweepAt = new Date();
  await db
    .update(blobs)
    .set({ dereferencedAt: new Date(sweepAt.getTime() - 48 * GC_HOUR_MS) })
    .where(eq(blobs.id, blobId));
  const rebind = await buildBind({
    blobId,
    document,
    owner,
    root,
    slotId: "gc-race-rebind",
  });
  return { blobId, document, owner, rebind, sweepAt };
}
