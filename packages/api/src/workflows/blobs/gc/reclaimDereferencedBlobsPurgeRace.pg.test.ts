import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  blobAuditObjects,
  blobDeletionDocumentProvenance,
  blobs,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createDereferencedBindRaceFixture,
  GC_GRACE_PERIOD_MS,
  lockBlobAuditRowForUpdate,
  lockDocumentRowForUpdate,
} from "../../../../test/helpers/blobWorkflows/gcFixtures";
import { runSynchronizedLockRace } from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import { buildDocumentPurgeRequest } from "../../../../test/helpers/documents/documentPurge";
import { runPurgeDocumentWorkflow } from "../../documents/mutations/purgeDocument";
import { runReclaimDereferencedBlobsWorkflow } from "./reclaimDereferencedBlobs";

async function createDetachedPurgeRaceFixture() {
  const fixture = await createDereferencedBindRaceFixture();
  const purgeRequest = await buildDocumentPurgeRequest({
    documentId: fixture.document.id,
    documentManifestHash: fixture.document.manifestHash,
    owner: fixture.owner,
    root: fixture.root,
  });
  return {
    ...fixture,
    runPurge: () =>
      runPurgeDocumentWorkflow(db, {
        documentId: fixture.document.id,
        fingerprint: fixture.owner.fingerprint,
        request: purgeRequest,
        userId: fixture.owner.userId,
      }),
    runReclaim: () =>
      runReclaimDereferencedBlobsWorkflow(db, {
        blobIds: [fixture.blobId],
        gracePeriodMs: GC_GRACE_PERIOD_MS,
        now: fixture.sweepAt,
      }),
  };
}

async function expectPrunedWithoutStaleProvenance(blobId: string) {
  expect(
    await db.select({ id: blobs.id }).from(blobs).where(eq(blobs.id, blobId)),
  ).toEqual([]);
  const [audit] = await db
    .select({ prunedAt: blobAuditObjects.prunedAt })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, blobId));
  expect(audit?.prunedAt).toBeInstanceOf(Date);
  expect(
    await db
      .select({ documentId: blobDeletionDocumentProvenance.documentId })
      .from(blobDeletionDocumentProvenance)
      .where(eq(blobDeletionDocumentProvenance.blobId, blobId)),
  ).toEqual([]);
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "reclamation racing document purge leaves no stale provenance when reclaim locks first",
  async () => {
    const fixture = await createDetachedPurgeRaceFixture();
    const [reclaimResult, purgeResult] = await runSynchronizedLockRace({
      acquireLock: (tx) => lockBlobAuditRowForUpdate(tx, fixture.blobId),
      firstQueryFragment: "blob_audit_objects",
      secondQueryFragment: "for update",
      startFirst: fixture.runReclaim,
      startSecond: fixture.runPurge,
    });

    expect(reclaimResult.reclaimedBlobIds).toContain(fixture.blobId);
    expect(purgeResult.response.documentId).toBe(fixture.document.id);
    await expectPrunedWithoutStaleProvenance(fixture.blobId);
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "reclamation racing document purge leaves no stale provenance when purge locks first",
  async () => {
    const fixture = await createDetachedPurgeRaceFixture();
    const [purgeResult, reclaimResult] = await runSynchronizedLockRace({
      acquireLock: (tx) => lockDocumentRowForUpdate(tx, fixture.document.id),
      firstQueryFragment: "documents",
      secondQueryFragment: "blobs",
      startFirst: fixture.runPurge,
      startSecond: fixture.runReclaim,
    });

    expect(purgeResult.response.documentId).toBe(fixture.document.id);
    expect(reclaimResult.reclaimedBlobIds).toContain(fixture.blobId);
    await expectPrunedWithoutStaleProvenance(fixture.blobId);
  },
  30_000,
);
