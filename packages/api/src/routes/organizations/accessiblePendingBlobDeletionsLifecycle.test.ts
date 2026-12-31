import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  attachmentBindings,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { isRegistrationResponse } from "@tearleads/validators/response";
import { and, eq, isNull } from "drizzle-orm";
import invariant from "invariant";
import { submitRegistration } from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  accessiblePendingDeletionPath,
  authHeaders,
  fetchAccessiblePendingDeletionsPage,
  injectContainerGrantProjection,
  seedDetachedBlobForDocument,
  setupSharedPendingDeletionOrgFixture,
} from "../../../test/helpers/blobs/accessiblePendingDeletionFixtures";
import {
  revokePureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import {
  addMemberGroupUser,
  removeMemberGroupUser,
} from "../../../test/helpers/organizations/organizationMember";
import { registeredUser } from "../../../test/helpers/registerUser";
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

test("multiple former bindings, rebinding, and projection tampering obey cryptographic authority", async () => {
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

test("ordinary organization members see pending deletions for peer roster-profile blobs", async () => {
  const owner = createTestUser();
  owner.fingerprint = await toFingerprint(owner.signing.signingPublicKey);
  const regRes = await submitRegistration(
    owner.signing.signingPublicKey,
    owner.signing.signingPrivateKey,
    owner.kem.publicKey,
    {
      device: owner.device,
      includeRosterProfileDocument: true,
      onGenesisStateHash: (stateHash) => {
        owner.userDeviceStateHash = stateHash;
        owner.userKeyEpoch = 1;
      },
      userKeyEpochSecret: owner.userKeyEpochSecret,
    },
  );
  expect(regRes.status, await regRes.clone().text()).toBe(200);
  const registered = await regRes.json();
  invariant(
    isRegistrationResponse(registered),
    "expected registration response",
  );
  owner.userId = registered.userId;
  owner.rootContainerId = registered.rootContainerId;
  await authenticate(owner);

  const member = await registeredUser();
  const outsider = await registeredUser();
  await addMemberGroupUser({
    actor: owner,
    memberUserId: member.userId,
    organizationId: registered.organizationId,
  });

  const ownerProfileDocId = registered.rosterProfileDocumentId;
  invariant(ownerProfileDocId, "expected provisioned roster profile document");
  const rosterBlob = await seedDetachedBlobForDocument({
    documentId: ownerProfileDocId,
    organizationId: registered.organizationId,
    slotId: "avatar",
  });

  const memberPage = await fetchAccessiblePendingDeletionsPage(
    registered.organizationId,
    member,
  );
  expect(memberPage.blobs.map((b) => b.blobId)).toEqual([rosterBlob.blobId]);

  const outsiderRes = await routeApp.request(
    accessiblePendingDeletionPath(registered.organizationId),
    { headers: authHeaders(outsider) },
  );
  expect(outsiderRes.status).toBe(403);
});
