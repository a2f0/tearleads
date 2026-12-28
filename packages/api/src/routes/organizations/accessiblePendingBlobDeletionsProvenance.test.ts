import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  attachmentBindings,
  blobDeletionDocumentProvenance,
} from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import {
  accessiblePendingDeletionPath,
  adminPendingDeletionPath,
  authHeaders,
  fetchAccessiblePendingDeletionsPage,
  injectContainerGrantProjection,
  listProvenanceDocumentIds,
  seedDetachedBlobForDocument,
  setupForeignRosterProfileFixture,
  setupSharedPendingDeletionOrgFixture,
} from "../../../test/helpers/blobs/accessiblePendingDeletionFixtures";
import { removeMemberGroupUser } from "../../../test/helpers/organizationMember";
import {
  revokePureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/pureApiContainerOps";
import { createPureApiDocument } from "../../../test/helpers/pureApiDocumentOps";
import { routeApp } from "../../routeApp";
import { deleteOrganizationRemoteRows } from "../../workflows/billing/organizationPurgeRows";
import { DEFAULT_BLOB_GC_GRACE_PERIOD_MS } from "../../workflows/blobs/gc/gracePeriod";
import { recordBlobObjectDeleted } from "../../workflows/blobs/gc/pendingBlobObjectDeletion";
import { runReclaimDereferencedBlobsWorkflow } from "../../workflows/blobs/gc/reclaimDereferencedBlobs";
import { deleteDocumentRows } from "../../workflows/documents/mutations/purgeDocumentRows";

const GRACE = DEFAULT_BLOB_GC_GRACE_PERIOD_MS;

test("post-pruning provenance enforces signed access, deduplication, revocation and atomic deletion cleanup", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const alicePruned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
    slotId: "slot-1",
  });
  await db.insert(attachmentBindings).values([
    {
      blobId: alicePruned.blobId,
      detachedAt: new Date(),
      documentId: f.docA.documentId,
      slotId: "slot-2",
    },
    {
      blobId: alicePruned.blobId,
      detachedAt: new Date(),
      documentId: f.docPrivate.documentId,
      slotId: "slot-private",
    },
  ]);
  const privatePruned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: f.docPrivate.documentId,
    organizationId: f.organizationId,
  });

  await runReclaimDereferencedBlobsWorkflow(db, {
    blobIds: [alicePruned.blobId, privatePruned.blobId],
  });
  expect(await listProvenanceDocumentIds(alicePruned.blobId)).toEqual(
    [f.docA.documentId, f.docPrivate.documentId].sort(),
  );

  // Tampering unsigned grant projections must not expose private deletion-pending rows.
  const privateManifestHash = await injectContainerGrantProjection({
    accessLevel: "read",
    containerId: f.folderPrivate,
    userId: f.alice.userId,
  });
  const alicePage = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
  );
  expect(alicePage.blobs.map((b) => b.blobId)).toEqual([alicePruned.blobId]);
  expect(alicePage.blobs[0]?.status).toBe("deletion-pending");
  await db
    .delete(accessManifestContainerGrantProjection)
    .where(
      and(
        eq(
          accessManifestContainerGrantProjection.manifestHash,
          privateManifestHash,
        ),
        eq(accessManifestContainerGrantProjection.subjectId, f.alice.userId),
      ),
    );
  expect(
    (await fetchAccessiblePendingDeletionsPage(f.organizationId, f.owner)).blobs
      .map((b) => b.blobId)
      .sort(),
  ).toEqual([alicePruned.blobId, privatePruned.blobId].sort());

  // Revoking folderA hides alicePruned immediately; re-granting restores it.
  await revokePureApiContainer({
    containerId: f.folderA,
    revokedUser: f.alice,
    signer: f.owner,
  });
  expect(
    await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice),
  ).toEqual({ blobs: [], nextAfterId: null });
  await sharePureApiContainer({
    accessLevel: "read",
    containerId: f.folderA,
    recipient: f.alice,
    signer: f.owner,
  });
  expect(
    (
      await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice)
    ).blobs.map((b) => b.blobId),
  ).toEqual([alicePruned.blobId]);

  // A rejected deletion acknowledgement must leave provenance intact.
  await expect(
    recordBlobObjectDeleted(db, {
      blobId: alicePruned.blobId,
      organizationId: f.organizationId,
      storageKey: `${alicePruned.storageKey}-mismatch`,
    }),
  ).rejects.toThrow("deletion acknowledgement was rejected");
  expect(await listProvenanceDocumentIds(alicePruned.blobId)).toEqual(
    [f.docA.documentId, f.docPrivate.documentId].sort(),
  );

  // Completing physical deletion clears provenance atomically and is idempotent.
  const ack = {
    blobId: alicePruned.blobId,
    organizationId: f.organizationId,
    storageKey: alicePruned.storageKey,
  };
  await recordBlobObjectDeleted(db, ack);
  expect(await listProvenanceDocumentIds(alicePruned.blobId)).toEqual([]);
  expect(
    await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice),
  ).toEqual({ blobs: [], nextAfterId: null });
  await recordBlobObjectDeleted(db, ack);

  // Org departure refuses subsequent member queries with 403.
  await revokePureApiContainer({
    containerId: f.folderA,
    revokedUser: f.alice,
    signer: f.owner,
  });
  await removeMemberGroupUser({
    actor: f.owner,
    memberUserId: f.alice.userId,
    organizationId: f.organizationId,
  });
  expect(
    (
      await routeApp.request(accessiblePendingDeletionPath(f.organizationId), {
        headers: authHeaders(f.alice),
      })
    ).status,
  ).toBe(403);
});

test("post-pruning provenance withholds foreign bound roster profile blobs without verified admin access", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const { bobProfileDoc, rosterContainer } =
    await setupForeignRosterProfileFixture(f);
  const bobProfilePruned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: bobProfileDoc.documentId,
    organizationId: f.organizationId,
  });
  await runReclaimDereferencedBlobsWorkflow(db, {
    blobIds: [bobProfilePruned.blobId],
  });
  await injectContainerGrantProjection({
    accessLevel: "admin",
    containerId: rosterContainer.containerId,
    userId: f.alice.userId,
  });

  expect(
    (
      await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice)
    ).blobs.map((b) => b.blobId),
  ).toEqual([]);
  expect(
    (
      await fetchAccessiblePendingDeletionsPage(f.organizationId, f.bob)
    ).blobs.map((b) => b.blobId),
  ).toEqual([bobProfilePruned.blobId]);
  expect(
    (
      await fetchAccessiblePendingDeletionsPage(f.organizationId, f.owner)
    ).blobs.map((b) => b.blobId),
  ).toEqual([bobProfilePruned.blobId]);
});

test("document purge deletes provenance immediately and purge-orphaned blobs fail closed after GC", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const docA2 = await createPureApiDocument({
    containerId: f.folderA,
    owner: f.owner,
  });
  const prunedShared = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  await db.insert(attachmentBindings).values({
    blobId: prunedShared.blobId,
    detachedAt: new Date(),
    documentId: docA2.documentId,
    slotId: "doc-a2-slot",
  });
  await runReclaimDereferencedBlobsWorkflow(db, {
    blobIds: [prunedShared.blobId],
  });
  expect(await listProvenanceDocumentIds(prunedShared.blobId)).toEqual(
    [f.docA.documentId, docA2.documentId].sort(),
  );

  // Purge docA: provenance for docA disappears, docA2 keeps blob visible.
  const purgeOrphaned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  await db.transaction((executor) =>
    deleteDocumentRows({
      documentIds: [f.docA.documentId],
      executor,
      orphanedBlobIds: [purgeOrphaned.blobId],
      retainAccessHistory: true,
    }),
  );
  expect(await listProvenanceDocumentIds(prunedShared.blobId)).toEqual([
    docA2.documentId,
  ]);
  await runReclaimDereferencedBlobsWorkflow(db, {
    blobIds: [purgeOrphaned.blobId],
  });
  expect(await listProvenanceDocumentIds(purgeOrphaned.blobId)).toEqual([]);
  expect(
    (
      await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice)
    ).blobs.map((b) => b.blobId),
  ).toEqual([prunedShared.blobId]);

  // Purge docA2: last provenance document disappears -> blob fails closed for Alice.
  await db.transaction((executor) =>
    deleteDocumentRows({
      documentIds: [docA2.documentId],
      executor,
      orphanedBlobIds: [],
      retainAccessHistory: true,
    }),
  );
  expect(await listProvenanceDocumentIds(prunedShared.blobId)).toEqual([]);
  expect(
    await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice),
  ).toEqual({ blobs: [], nextAfterId: null });

  const adminBody = (await (
    await routeApp.request(adminPendingDeletionPath(f.organizationId), {
      headers: authHeaders(f.owner),
    })
  ).json()) as { blobs: Array<{ blobId: string }> };
  expect(adminBody.blobs.map((b) => b.blobId).sort()).toEqual(
    [prunedShared.blobId, purgeOrphaned.blobId].sort(),
  );
});

test("organization purge deletes only its own post-pruning provenance rows", async () => {
  const organizationId = crypto.randomUUID();
  const otherOrganizationId = crypto.randomUUID();
  const ownBlobId = crypto.randomUUID();
  const otherBlobId = crypto.randomUUID();
  await db.insert(blobDeletionDocumentProvenance).values([
    { blobId: ownBlobId, documentId: crypto.randomUUID(), organizationId },
    {
      blobId: otherBlobId,
      documentId: crypto.randomUUID(),
      organizationId: otherOrganizationId,
    },
  ]);

  await db.transaction((executor) =>
    deleteOrganizationRemoteRows({
      executor,
      groupIds: [],
      now: new Date(),
      organizationId,
      scope: {
        blobIds: [],
        containerIds: [],
        documentIds: [],
        freedDocumentIds: [],
        liveContainerIds: [],
      },
    }),
  );

  expect(
    await db
      .select()
      .from(blobDeletionDocumentProvenance)
      .where(eq(blobDeletionDocumentProvenance.organizationId, organizationId)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(blobDeletionDocumentProvenance)
      .where(
        eq(blobDeletionDocumentProvenance.organizationId, otherOrganizationId),
      ),
  ).toHaveLength(1);
});
