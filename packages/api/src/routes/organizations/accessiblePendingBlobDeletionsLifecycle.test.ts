import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  attachmentBindings,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  accessiblePendingDeletionPath,
  authHeaders,
  fetchAccessiblePendingDeletionsPage,
  injectContainerGrantProjection,
  seedDetachedBlobForDocument,
  setupSharedPendingDeletionOrgFixture,
} from "../../../test/helpers/blobs/accessiblePendingDeletionFixtures";
import { createCompositeContainer } from "../../../test/helpers/containers/createFixtures";
import { removeMemberGroupUser } from "../../../test/helpers/organizationMember";
import {
  fetchContainerProjection,
  revokePureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/pureApiContainerOps";
import { createPureApiDocument } from "../../../test/helpers/pureApiDocumentOps";
import { routeApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { runListAccessiblePendingBlobDeletionsWorkflow } from "../../workflows/blobs/accessiblePendingDeletions";

test("revocation, new grants and organization departure take effect immediately on subsequent pages", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const blob1 = await seedDetachedBlobForDocument({
    blobId: "10000000-0000-4000-8000-000000000001",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const blob2 = await seedDetachedBlobForDocument({
    blobId: "10000000-0000-4000-8000-000000000002",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });
  const blob3 = await seedDetachedBlobForDocument({
    blobId: "10000000-0000-4000-8000-000000000003",
    documentId: f.docA.documentId,
    organizationId: f.organizationId,
  });

  const page1 = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
    "?limit=1",
  );
  expect(page1.blobs.map((b) => b.blobId)).toEqual([blob1.blobId]);
  if (!page1.nextAfterId) throw new Error("Expected continuation cursor");
  const cursorQuery = `?cursor=${encodeURIComponent(page1.nextAfterId)}`;

  await revokePureApiContainer({
    containerId: f.folderA,
    revokedUser: f.alice,
    signer: f.owner,
  });
  expect(
    await fetchAccessiblePendingDeletionsPage(
      f.organizationId,
      f.alice,
      `${cursorQuery}&limit=1`,
    ),
  ).toEqual({ blobs: [], nextAfterId: null });

  await sharePureApiContainer({
    accessLevel: "read",
    containerId: f.folderA,
    recipient: f.alice,
    signer: f.owner,
  });
  const afterRegrant = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
    cursorQuery,
  );
  expect(afterRegrant.blobs.map((b) => b.blobId)).toEqual([
    blob2.blobId,
    blob3.blobId,
  ]);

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
  const afterDeparture = await routeApp.request(
    `${accessiblePendingDeletionPath(f.organizationId)}${cursorQuery}`,
    { headers: authHeaders(f.alice) },
  );
  expect(afterDeparture.status).toBe(403);
});

test("multiple former bindings, rebinding, projection tampering and foreign roster profiles obey cryptographic authority", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();

  const multiBound = await seedDetachedBlobForDocument({
    documentId: f.docPrivate.documentId,
    organizationId: f.organizationId,
    slotId: "private-slot",
  });
  await db.insert(attachmentBindings).values({
    blobId: multiBound.blobId,
    detachedAt: new Date(),
    documentId: f.docA.documentId,
    slotId: "shared-slot",
  });

  const beforeRebind = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
  );
  expect(beforeRebind.blobs.map((b) => b.blobId)).toEqual([multiBound.blobId]);

  await db.insert(attachmentBindings).values({
    blobId: multiBound.blobId,
    detachedAt: null,
    documentId: f.docPrivate.documentId,
    slotId: "rebound-active-slot",
  });
  expect(
    await fetchAccessiblePendingDeletionsPage(f.organizationId, f.alice),
  ).toEqual({ blobs: [], nextAfterId: null });

  await db
    .delete(attachmentBindings)
    .where(
      and(
        eq(attachmentBindings.blobId, multiBound.blobId),
        isNull(attachmentBindings.detachedAt),
      ),
    );
  const privateOnlyBlob = await seedDetachedBlobForDocument({
    documentId: f.docPrivate.documentId,
    organizationId: f.organizationId,
  });
  const privateManifestHash = await injectContainerGrantProjection({
    accessLevel: "read",
    containerId: f.folderPrivate,
    userId: f.alice.userId,
  });

  const afterTamperedProjection = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
  );
  expect(afterTamperedProjection.blobs.map((b) => b.blobId)).toEqual([
    multiBound.blobId,
  ]);
  expect(afterTamperedProjection.blobs.map((b) => b.blobId)).not.toContain(
    privateOnlyBlob.blobId,
  );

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

  const currentRoot = await fetchContainerProjection(
    f.owner,
    f.rootContainerId,
  );
  const { container: rosterContainer } = await createCompositeContainer({
    parent: currentRoot.bundle,
    parentKekState: currentRoot.kekState,
    signer: f.owner,
    systemSlot: organizationRosterProfileContainerSystemSlot(f.organizationId),
  });
  const bobProfileDoc = await createPureApiDocument({
    containerId: rosterContainer.containerId,
    owner: f.owner,
  });
  await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: bobProfileDoc.documentId })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, f.organizationId),
        eq(organizationRosterEntries.userId, f.bob.userId),
      ),
    );
  const bobProfileBlob = await seedDetachedBlobForDocument({
    documentId: bobProfileDoc.documentId,
    organizationId: f.organizationId,
  });
  for (const recipient of [f.alice, f.bob]) {
    await sharePureApiContainer({
      accessLevel: "read",
      containerId: f.rootContainerId,
      recipient,
      signer: f.owner,
    });
  }
  await injectContainerGrantProjection({
    accessLevel: "admin",
    containerId: rosterContainer.containerId,
    userId: f.alice.userId,
  });

  const aliceWithRootRead = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
  );
  expect(aliceWithRootRead.blobs.map((b) => b.blobId)).not.toContain(
    bobProfileBlob.blobId,
  );
  const bobWithRootRead = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.bob,
  );
  expect(bobWithRootRead.blobs.map((b) => b.blobId)).toContain(
    bobProfileBlob.blobId,
  );
  const ownerAccessible = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.owner,
  );
  expect(ownerAccessible.blobs.map((b) => b.blobId)).toContain(
    bobProfileBlob.blobId,
  );
});

test("pagination skips rejected candidates and resumes cleanly across a scan-cap boundary", async () => {
  const f = await setupSharedPendingDeletionOrgFixture();
  const [rejected1, rejected2, accessible1, accessible2] = await Promise.all(
    [
      ["20000000-0000-4000-8000-000000000001", f.docPrivate.documentId],
      ["20000000-0000-4000-8000-000000000002", f.docPrivate.documentId],
      ["20000000-0000-4000-8000-000000000003", f.docA.documentId],
      ["20000000-0000-4000-8000-000000000004", f.docA.documentId],
    ].map(([blobId, documentId]) =>
      seedDetachedBlobForDocument({
        blobId: blobId ?? "",
        documentId: documentId ?? "",
        organizationId: f.organizationId,
      }),
    ),
  );
  if (!rejected1 || !rejected2 || !accessible1 || !accessible2) {
    throw new Error("Expected four seeded blobs");
  }

  await injectContainerGrantProjection({
    accessLevel: "read",
    containerId: f.folderPrivate,
    userId: f.alice.userId,
  });

  const firstRoutePage = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
    "?limit=1",
  );
  expect(firstRoutePage.blobs.map((b) => b.blobId)).toEqual([
    accessible1.blobId,
  ]);
  if (!firstRoutePage.nextAfterId) throw new Error("Expected cursor");
  const secondRoutePage = await fetchAccessiblePendingDeletionsPage(
    f.organizationId,
    f.alice,
    `?cursor=${encodeURIComponent(firstRoutePage.nextAfterId)}&limit=1`,
  );
  expect(secondRoutePage.blobs.map((b) => b.blobId)).toEqual([
    accessible2.blobId,
  ]);
  expect(secondRoutePage.nextAfterId).toBeNull();

  const { documentSyncCursorHmacKey } = getDefaultApiServiceRuntime();
  const runCapped = (cursor?: string) =>
    runListAccessiblePendingBlobDeletionsWorkflow(db, {
      ...(cursor === undefined ? {} : { cursor }),
      cursorHmacKey: documentSyncCursorHmacKey,
      limit: 1,
      maxScannedCandidates: 2,
      organizationId: f.organizationId,
      userId: f.alice.userId,
    });
  const cappedPage1 = await runCapped();
  expect(cappedPage1.blobs).toEqual([]);
  expect(cappedPage1.nextAfterId).toMatch(/^m1\/[A-Za-z0-9_-]{86}$/u);
  expect(cappedPage1.nextAfterId).not.toContain(rejected1.blobId);
  expect(cappedPage1.nextAfterId).not.toContain(rejected2.blobId);
  if (!cappedPage1.nextAfterId) throw new Error("Expected capped cursor");

  const cappedPage2 = await runCapped(cappedPage1.nextAfterId);
  expect(cappedPage2.blobs.map((b) => b.blobId)).toEqual([accessible1.blobId]);
  if (!cappedPage2.nextAfterId) throw new Error("Expected second cursor");

  const cappedPage3 = await runCapped(cappedPage2.nextAfterId);
  expect(cappedPage3.blobs.map((b) => b.blobId)).toEqual([accessible2.blobId]);
  expect(cappedPage3.nextAfterId).toBeNull();
});
