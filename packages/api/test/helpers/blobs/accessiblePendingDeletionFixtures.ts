import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestHeads,
  attachmentBindings,
  blobAuditObjects,
  blobDeletionDocumentProvenance,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  type PendingBlobDeletionsResponse,
  PendingBlobDeletionsResponseSchema,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { routeApp } from "../../../src/routeApp";
import { createCompositeContainer } from "../containers/createFixtures";
import {
  asVerifiedContainerManifest,
  registeredRoot,
} from "../keyingWriterProjectionKit";
import { addMemberGroupUser } from "../organizationMember";
import { seedPendingBlobDeletion } from "../pendingBlobDeletion";
import {
  createPureApiChild,
  fetchContainerProjection,
  sharePureApiContainer,
} from "../pureApiContainerOps";
import { createPureApiDocument } from "../pureApiDocumentOps";
import { registeredUser } from "../registerUser";

export const authHeaders = (user: TestUser) => ({
  Authorization: `Bearer ${user.token}`,
});

export const accessiblePendingDeletionPath = (organizationId: string) =>
  `/organizations/${organizationId}/blobs/pending-deletion/accessible`;

export const adminPendingDeletionPath = (organizationId: string) =>
  `/organizations/${organizationId}/blobs/pending-deletion`;

export async function fetchAccessiblePendingDeletionsPage(
  organizationId: string,
  user: TestUser,
  query = "",
): Promise<PendingBlobDeletionsResponse> {
  const response = await routeApp.request(
    `${accessiblePendingDeletionPath(organizationId)}${query}`,
    { headers: authHeaders(user) },
  );
  if (response.status !== 200) {
    throw new Error(
      `Expected 200 from accessible pending deletions, got ${response.status}: ${await response.text()}`,
    );
  }
  return PendingBlobDeletionsResponseSchema.parse(await response.json());
}

export async function injectContainerGrantProjection(input: {
  readonly accessLevel: "read" | "write" | "admin";
  readonly containerId: string;
  readonly userId: string;
}): Promise<string> {
  const [head] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, "container"),
        eq(accessManifestHeads.objectId, input.containerId),
      ),
    )
    .limit(1);
  if (!head) throw new Error(`Missing container head for ${input.containerId}`);
  await db.insert(accessManifestContainerGrantProjection).values({
    accessLevel: input.accessLevel,
    containerId: input.containerId,
    manifestHash: head.manifestHash,
    subjectId: input.userId,
    subjectType: "user",
  });
  return head.manifestHash;
}

export async function seedDetachedBlobForDocument(input: {
  readonly ageMs?: number;
  readonly blobId?: string;
  readonly documentId: string;
  readonly organizationId: string;
  readonly slotId?: string;
}) {
  const seeded = await seedPendingBlobDeletion(db, input.organizationId, {
    ...(input.ageMs === undefined ? {} : { ageMs: input.ageMs }),
    ...(input.blobId === undefined ? {} : { blobId: input.blobId }),
  });
  await db.insert(attachmentBindings).values({
    blobId: seeded.blobId,
    detachedAt: new Date(),
    documentId: input.documentId,
    slotId: input.slotId ?? `slot-${seeded.blobId.slice(0, 8)}`,
  });
  return seeded;
}

export async function seedLegacyPrunedBlob(input: {
  readonly blobId?: string;
  readonly organizationId: string;
}) {
  const blobId = input.blobId ?? crypto.randomUUID();
  const storageKey = `organizations/${input.organizationId}/blob-stages/${blobId}`;
  await db.insert(blobAuditObjects).values({
    blobId,
    byteLength: 512,
    historicalBytesRetained: false,
    liveStorageKey: storageKey,
    organizationId: input.organizationId,
    prunedAt: new Date(),
    retentionMode: "live_only",
    sha256: "a".repeat(64),
  });
  return { blobId, storageKey };
}

export async function listProvenanceDocumentIds(
  blobId: string,
): Promise<string[]> {
  const rows = await db
    .select({ documentId: blobDeletionDocumentProvenance.documentId })
    .from(blobDeletionDocumentProvenance)
    .where(eq(blobDeletionDocumentProvenance.blobId, blobId));
  return rows.map((row) => row.documentId).sort();
}

export async function setupForeignRosterProfileFixture(
  f: Awaited<ReturnType<typeof setupSharedPendingDeletionOrgFixture>>,
) {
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
  for (const recipient of [f.alice, f.bob]) {
    await sharePureApiContainer({
      accessLevel: "read",
      containerId: f.rootContainerId,
      recipient,
      signer: f.owner,
    });
  }
  return { bobProfileDoc, rosterContainer };
}

export async function setupSharedPendingDeletionOrgFixture() {
  const { owner, root } = await registeredRoot();
  const rootManifest = asVerifiedContainerManifest(root.bundle);
  const organizationId = rootManifest.state.organizationId;
  const rootContainerId = rootManifest.state.containerId;

  const alice = await registeredUser();
  const bob = await registeredUser();
  const outsider = await registeredUser();
  await addMemberGroupUser({
    actor: owner,
    memberUserId: alice.userId,
    organizationId,
  });
  await addMemberGroupUser({
    actor: owner,
    memberUserId: bob.userId,
    organizationId,
  });

  const folderA = await createPureApiChild(owner, rootContainerId);
  const folderB = await createPureApiChild(owner, rootContainerId);
  const folderPrivate = await createPureApiChild(owner, rootContainerId);

  await sharePureApiContainer({
    accessLevel: "read",
    containerId: folderA,
    recipient: alice,
    signer: owner,
  });
  await sharePureApiContainer({
    accessLevel: "read",
    containerId: folderB,
    recipient: bob,
    signer: owner,
  });

  const docA = await createPureApiDocument({ containerId: folderA, owner });
  const docB = await createPureApiDocument({ containerId: folderB, owner });
  const docPrivate = await createPureApiDocument({
    containerId: folderPrivate,
    owner,
  });

  return {
    alice,
    bob,
    docA,
    docB,
    docPrivate,
    folderA,
    folderB,
    folderPrivate,
    organizationId,
    outsider,
    owner,
    rootContainerId,
  };
}
