import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { attachmentBindings, blobs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { bindForTest } from "../../../../test/helpers/blobs/blobAttachmentKit";
import {
  createDereferencedBindRaceFixture,
  GC_GRACE_PERIOD_MS,
  lockBlobAuditRowForUpdate,
  lockDocumentRowForUpdate,
  settleBindOutcome,
} from "../../../../test/helpers/blobWorkflows/gcFixtures";
import { runSynchronizedLockRace } from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import { runReclaimDereferencedBlobsWorkflow } from "./reclaimDereferencedBlobs";

function startRebind(
  fixture: Awaited<ReturnType<typeof createDereferencedBindRaceFixture>>,
) {
  return settleBindOutcome(
    bindForTest({
      blobId: fixture.blobId,
      owner: fixture.owner,
      request: fixture.rebind.request,
    }),
  );
}

function startReclaim(sweepAt: Date) {
  return runReclaimDereferencedBlobsWorkflow(db, {
    gracePeriodMs: GC_GRACE_PERIOD_MS,
    now: sweepAt,
  });
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a bind that locks first revives the blob before reclamation",
  async () => {
    const fixture = await createDereferencedBindRaceFixture();
    const [bindResult, result] = await runSynchronizedLockRace({
      acquireLock: (tx) => lockDocumentRowForUpdate(tx, fixture.document.id),
      firstQueryFragment: "documents",
      secondQueryFragment: "blobs",
      startFirst: () => startRebind(fixture),
      startSecond: () => startReclaim(fixture.sweepAt),
    });

    expect(bindResult).toEqual({ kind: "fulfilled" });
    expect(result.reclaimedBlobIds).not.toContain(fixture.blobId);
    const [blob] = await db
      .select({ dereferencedAt: blobs.dereferencedAt })
      .from(blobs)
      .where(eq(blobs.id, fixture.blobId));
    const [binding] = await db
      .select({ detachedAt: attachmentBindings.detachedAt })
      .from(attachmentBindings)
      .where(eq(attachmentBindings.id, fixture.rebind.binding.bindingId));
    expect(blob?.dereferencedAt).toBeNull();
    expect(binding?.detachedAt).toBeNull();
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "reclamation that locks first rejects the bind without a dangling row",
  async () => {
    const fixture = await createDereferencedBindRaceFixture();
    const [result, bindResult] = await runSynchronizedLockRace({
      acquireLock: (tx) => lockBlobAuditRowForUpdate(tx, fixture.blobId),
      firstQueryFragment: "blob_audit_objects",
      secondQueryFragment: "blobs",
      startFirst: () => startReclaim(fixture.sweepAt),
      startSecond: () => startRebind(fixture),
    });

    expect(result.reclaimedBlobIds).toContain(fixture.blobId);
    expect(bindResult).toMatchObject({
      error: { message: "Blob not found", status: 404 },
      kind: "rejected",
    });
    const blobRows = await db
      .select({ id: blobs.id })
      .from(blobs)
      .where(eq(blobs.id, fixture.blobId));
    const bindingRows = await db
      .select({ id: attachmentBindings.id })
      .from(attachmentBindings)
      .where(eq(attachmentBindings.id, fixture.rebind.binding.bindingId));
    expect(blobRows).toEqual([]);
    expect(bindingRows).toEqual([]);
  },
  30_000,
);
