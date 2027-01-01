import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { PendingBlobDeletionsResponseSchema } from "@tearleads/validators/response";
import {
  accessiblePendingDeletionPath,
  adminPendingDeletionPath,
  authHeaders,
  fetchAccessiblePendingDeletionsPage,
  listProvenanceDocumentIds,
  seedDetachedBlobForDocument,
  seedUnprovenancedPrunedBlob,
  setupSharedPendingDeletionOrgFixture,
} from "../../../test/helpers/blobs/accessiblePendingDeletionFixtures";
import { seedPendingBlobDeletion } from "../../../test/helpers/blobs/pendingBlobDeletion";
import { createPureApiDocument } from "../../../test/helpers/documents/pureApiDocumentOps";
import {
  asVerifiedContainerManifest,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { registeredUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";
import { DEFAULT_BLOB_GC_GRACE_PERIOD_MS } from "../../workflows/blobs/gc/gracePeriod";
import {
  recordBlobObjectDeleted,
  recordBlobObjectDeletionAttempt,
} from "../../workflows/blobs/gc/pendingBlobObjectDeletion";
import { runReclaimDereferencedBlobsWorkflow } from "../../workflows/blobs/gc/reclaimDereferencedBlobs";

const GRACE = DEFAULT_BLOB_GC_GRACE_PERIOD_MS;

test("ordinary members see authorized live and provenance-backed pruned blobs while unrelated and unprovenanced rows stay hidden", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const otherOrg = await registeredRoot();
  const otherOrgId = asVerifiedContainerManifest(otherOrg.root.bundle).state
    .organizationId;
  const otherOrgDoc = await createPureApiDocument({
    containerId: otherOrg.root.kekState.containerId,
    owner: otherOrg.owner,
  });
  const quietMember = await registeredUser();
  await addMemberGroupUser({
    actor: f.owner,
    memberUserId: quietMember.userId,
    organizationId: f.organizationId,
  });

  const aliceGrace = await seedDetachedBlobForDocument({
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const aliceEligible = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const bobBlob = await seedDetachedBlobForDocument({
    documentId: f.docB.documentId,
    organizationId: f.organizationId,
  });
  const privateBlob = await seedDetachedBlobForDocument({
    documentId: f.docPrivate.documentId,
    organizationId: f.organizationId,
  });
  const noProvenanceBlob = await seedPendingBlobDeletion(db, f.organizationId);
  const unprovenancedPrunedBlob = await seedUnprovenancedPrunedBlob({
    organizationId: f.organizationId,
  });
  const prunedAliceBlob = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const foreignOrgBlob = await seedDetachedBlobForDocument({
    documentId: otherOrgDoc.documentId,
    organizationId: otherOrgId,
  });

  const reclaimed = await runReclaimDereferencedBlobsWorkflow(db, {
    blobIds: [prunedAliceBlob.blobId],
  });
  expect(reclaimed.reclaimedBlobIds).toEqual([prunedAliceBlob.blobId]);
  expect(await listProvenanceDocumentIds(prunedAliceBlob.blobId)).toEqual([
    f.docA.documentId,
  ]);
  expect(
    await recordBlobObjectDeletionAttempt(db, {
      blobId: prunedAliceBlob.blobId,
      organizationId: f.organizationId,
      storageKey: prunedAliceBlob.storageKey,
    }),
  ).toBe(true);

  expect(
    (await routeApp.request(accessiblePendingDeletionPath(f.organizationId)))
      .status,
  ).toBe(401);
  const outsiderRes = await routeApp.request(
    accessiblePendingDeletionPath(f.organizationId),
    { headers: authHeaders(f.outsider) },
  );
  expect(outsiderRes.status).toBe(403);
  expect(await outsiderRes.text()).not.toContain(aliceGrace.blobId);

  expect(
    await fetchAccessiblePendingDeletionsPage(f.organizationId, quietMember),
  ).toEqual({
    blobs: [],
    nextAfterId: null,
  });

  const aliceRes = await routeApp.request(
    accessiblePendingDeletionPath(f.organizationId),
    { headers: authHeaders(f.alice) },
  );
  expect(aliceRes.status).toBe(200);
  const aliceRaw = await aliceRes.text();
  const alicePage = PendingBlobDeletionsResponseSchema.parse(
    JSON.parse(aliceRaw),
  );
  expect(alicePage.nextAfterId).toBeNull();
  expect(alicePage.blobs.map((b) => b.blobId).sort()).toEqual(
    [aliceGrace.blobId, aliceEligible.blobId, prunedAliceBlob.blobId].sort(),
  );
  expect(
    alicePage.blobs.find((b) => b.blobId === aliceGrace.blobId)?.status,
  ).toBe("grace-period");
  expect(
    alicePage.blobs.find((b) => b.blobId === aliceEligible.blobId)?.status,
  ).toBe("eligible");
  const prunedRow = alicePage.blobs.find(
    (b) => b.blobId === prunedAliceBlob.blobId,
  );
  expect(prunedRow?.status).toBe("deletion-pending");
  expect(prunedRow?.dereferencedAt).toBeNull();
  expect(prunedRow?.eligibleAfter).toBeNull();
  expect(prunedRow?.reclaimAttemptedAt).toBeNull();
  expect(prunedRow?.prunedAt).toEqual(expect.any(String));
  expect(prunedRow?.objectDeleteAttemptedAt).toEqual(expect.any(String));
  for (const forbidden of [
    bobBlob.blobId,
    privateBlob.blobId,
    noProvenanceBlob.blobId,
    unprovenancedPrunedBlob.blobId,
    foreignOrgBlob.blobId,
    aliceGrace.storageKey,
    prunedAliceBlob.storageKey,
    "sha256",
  ]) {
    expect(aliceRaw).not.toContain(forbidden);
  }

  const bobPage = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.bob,
  );
  expect(bobPage.blobs.map((b) => b.blobId)).toEqual([bobBlob.blobId]);

  const adminRes = await routeApp.request(
    adminPendingDeletionPath(f.organizationId),
    { headers: authHeaders(f.owner) },
  );
  expect(adminRes.status).toBe(200);
  const adminPage = PendingBlobDeletionsResponseSchema.parse(
    await adminRes.json(),
  );
  expect(adminPage.blobs.map((b) => b.blobId).sort()).toEqual(
    [
      aliceGrace.blobId,
      aliceEligible.blobId,
      bobBlob.blobId,
      privateBlob.blobId,
      noProvenanceBlob.blobId,
      unprovenancedPrunedBlob.blobId,
      prunedAliceBlob.blobId,
    ].sort(),
  );
  expect(
    adminPage.blobs.find((b) => b.blobId === prunedAliceBlob.blobId)?.status,
  ).toBe("deletion-pending");
  expect(
    adminPage.blobs.find((b) => b.blobId === unprovenancedPrunedBlob.blobId)
      ?.status,
  ).toBe("deletion-pending");

  await recordBlobObjectDeleted(db, {
    blobId: prunedAliceBlob.blobId,
    organizationId: f.organizationId,
    storageKey: prunedAliceBlob.storageKey,
  });
  expect(await listProvenanceDocumentIds(prunedAliceBlob.blobId)).toEqual([]);
  const aliceAfterDelete = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
  );
  expect(aliceAfterDelete.blobs.map((b) => b.blobId).sort()).toEqual(
    [aliceGrace.blobId, aliceEligible.blobId].sort(),
  );
  const adminAfterDelete = PendingBlobDeletionsResponseSchema.parse(
    await (
      await routeApp.request(adminPendingDeletionPath(f.organizationId), {
        headers: authHeaders(f.owner),
      })
    ).json(),
  );
  expect(adminAfterDelete.blobs.map((b) => b.blobId)).not.toContain(
    prunedAliceBlob.blobId,
  );
});

test("sealed cursors reject cross-user, cross-org, forged and outsider requests while paginating cleanly", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const aliceSecondOrg = await registeredRoot();
  const aliceSecondOrgId = asVerifiedContainerManifest(
    aliceSecondOrg.root.bundle,
  ).state.organizationId;
  await addMemberGroupUser({
    actor: aliceSecondOrg.owner,
    memberUserId: f.alice.userId,
    organizationId: aliceSecondOrgId,
  });

  const blob1 = await seedDetachedBlobForDocument({
    blobId: "00000000-0000-4000-8000-000000000001",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const blob2 = await seedDetachedBlobForDocument({
    blobId: "00000000-0000-4000-8000-000000000002",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  await seedDetachedBlobForDocument({
    blobId: "00000000-0000-4000-8000-000000000003",
    documentId: f.docPrivate.documentId,
    organizationId: f.organizationId,
  });

  const first = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
    "?limit=1",
  );
  expect(first.blobs.map((b) => b.blobId)).toEqual([blob1.blobId]);
  expect(first.nextAfterId).toMatch(/^m1\/[A-Za-z0-9_-]{86}$/u);
  if (!first.nextAfterId) throw new Error("Expected sealed cursor");

  const nextQuery = `?cursor=${encodeURIComponent(first.nextAfterId)}&limit=1`;
  const refused = await Promise.all([
    routeApp.request(
      `${accessiblePendingDeletionPath(f.organizationId)}${nextQuery}`,
      { headers: authHeaders(f.bob) },
    ),
    routeApp.request(
      `${accessiblePendingDeletionPath(aliceSecondOrgId)}${nextQuery}`,
      { headers: authHeaders(f.alice) },
    ),
    routeApp.request(
      `${accessiblePendingDeletionPath(f.organizationId)}${nextQuery}`,
      { headers: authHeaders(f.outsider) },
    ),
  ]);
  expect(refused.map((res) => res.status)).toEqual([400, 400, 403]);
  for (const query of [
    "limit=0",
    "limit=101",
    "limit=1.5",
    "cursor=forged-cursor",
  ]) {
    expect(
      (
        await routeApp.request(
          `${accessiblePendingDeletionPath(f.organizationId)}?${query}`,
          { headers: authHeaders(f.alice) },
        )
      ).status,
    ).toBe(400);
  }

  const second = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
    nextQuery,
  );
  expect(second.blobs.map((b) => b.blobId)).toEqual([blob2.blobId]);
  expect(second.nextAfterId).toBeNull();
});

test("mixed live and deletion-pending rows paginate in strict blobId order without duplicates or gaps", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const blob1Grace = await seedDetachedBlobForDocument({
    blobId: "30000000-0000-4000-8000-000000000001",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const blob2Pruned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    blobId: "30000000-0000-4000-8000-000000000002",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const blob3PrivatePruned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    blobId: "30000000-0000-4000-8000-000000000003",
    documentId: f.docPrivate.documentId,
    organizationId: f.organizationId,
  });
  const blob4Eligible = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    blobId: "30000000-0000-4000-8000-000000000004",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  await seedUnprovenancedPrunedBlob({
    blobId: "30000000-0000-4000-8000-000000000005",
    organizationId: f.organizationId,
  });
  const blob6Pruned = await seedDetachedBlobForDocument({
    ageMs: 2 * GRACE,
    blobId: "30000000-0000-4000-8000-000000000006",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });

  await runReclaimDereferencedBlobsWorkflow(db, {
    blobIds: [
      blob2Pruned.blobId,
      blob3PrivatePruned.blobId,
      blob6Pruned.blobId,
    ],
  });

  const collected: Array<{ blobId: string; status: string }> = [];
  let cursor: string | null = null;
  for (let pageIndex = 0; pageIndex < 6; pageIndex += 1) {
    const query =
      cursor === null
        ? "?limit=1"
        : `?cursor=${encodeURIComponent(cursor)}&limit=1`;
    const page = await fetchAccessiblePendingDeletionsPage(
      f.organizationId,
      f.alice,
      query,
    );
    collected.push(
      ...page.blobs.map((b) => ({ blobId: b.blobId, status: b.status })),
    );
    cursor = page.nextAfterId;
    if (cursor === null) break;
  }

  expect(cursor).toBeNull();
  expect(collected).toEqual([
    { blobId: blob1Grace.blobId, status: "grace-period" },
    { blobId: blob2Pruned.blobId, status: "deletion-pending" },
    { blobId: blob4Eligible.blobId, status: "eligible" },
    { blobId: blob6Pruned.blobId, status: "deletion-pending" },
  ]);
});
