import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containers,
} from "@tearleads/api-shared/schema";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { MAX_ROTATION_CONTAINER_REKEYS } from "@tearleads/validators/util";
import { eq } from "drizzle-orm";
import {
  assertOrganizationCarriedRekeyCap,
  countOrganizationCarriedRekeyNodes,
} from "./carriedRekeyCap";

function nextManifestHash(): string {
  return `${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
}

async function seedContainer(input: {
  readonly depth: number;
  readonly organizationId: string;
  readonly parentId: string | null;
}): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(containers).values({
    depth: input.depth,
    id,
    organizationId: input.organizationId,
    parentId: input.parentId,
  });
  return id;
}

async function seedDirectGrant(input: {
  readonly containerId: string;
  readonly organizationId: string;
}): Promise<void> {
  const manifestHash = nextManifestHash();
  await db.insert(accessManifestHeads).values({
    epoch: 1,
    manifestHash,
    objectId: input.containerId,
    objectKind: "container",
    organizationId: input.organizationId,
  });
  await db.insert(accessManifestContainerGrantProjection).values({
    accessLevel: "write",
    containerId: input.containerId,
    manifestHash,
    subjectId: crypto.randomUUID(),
    subjectType: "user",
  });
}

async function seedDocumentLinks(input: {
  readonly containerIds: readonly string[];
  readonly documentId?: string;
  readonly epoch?: number;
  readonly liveHead?: boolean;
  readonly organizationId: string;
}): Promise<{ readonly documentId: string; readonly manifestHash: string }> {
  const documentId = input.documentId ?? crypto.randomUUID();
  const manifestHash = nextManifestHash();
  if (input.liveHead !== false) {
    await db
      .insert(accessManifestHeads)
      .values({
        epoch: input.epoch ?? 1,
        manifestHash,
        objectId: documentId,
        objectKind: "document",
        organizationId: input.organizationId,
      })
      .onConflictDoUpdate({
        set: { epoch: input.epoch ?? 1, manifestHash },
        target: [accessManifestHeads.objectKind, accessManifestHeads.objectId],
      });
  }
  await db.insert(accessManifestDocumentLinkProjection).values(
    input.containerIds.map((containerId) => ({
      containerId,
      documentId,
      manifestHash,
    })),
  );
  return { documentId, manifestHash };
}

test("countOrganizationCarriedRekeyNodes counts non-root grant ancestors and multi-linked closures accurately", async () => {
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const root = await seedContainer({
    depth: 0,
    organizationId: orgId,
    parentId: null,
  });

  // Empty org, granted root (depth 0), and granted direct root child (depth 1)
  // have zero non-root proper ancestors -> 0 carry nodes.
  await seedDirectGrant({ containerId: root, organizationId: orgId });
  const depth1Granted = await seedContainer({
    depth: 1,
    organizationId: orgId,
    parentId: root,
  });
  await seedDirectGrant({ containerId: depth1Granted, organizationId: orgId });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(0);

  // Single-linked document at depth 3 contributes 0 carry nodes.
  const s1 = await seedContainer({
    depth: 1,
    organizationId: orgId,
    parentId: root,
  });
  const s2 = await seedContainer({
    depth: 2,
    organizationId: orgId,
    parentId: s1,
  });
  const s3 = await seedContainer({
    depth: 3,
    organizationId: orgId,
    parentId: s2,
  });
  await seedDocumentLinks({ containerIds: [s3], organizationId: orgId });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(0);

  // Another organization's grants and multi-links never affect orgId.
  const otherRoot = await seedContainer({
    depth: 0,
    organizationId: otherOrgId,
    parentId: null,
  });
  const otherMid = await seedContainer({
    depth: 1,
    organizationId: otherOrgId,
    parentId: otherRoot,
  });
  const otherLeaf = await seedContainer({
    depth: 2,
    organizationId: otherOrgId,
    parentId: otherMid,
  });
  await seedDirectGrant({ containerId: otherLeaf, organizationId: otherOrgId });
  await seedDocumentLinks({
    containerIds: [otherRoot, otherMid],
    organizationId: otherOrgId,
  });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(0);

  // Directly granted container at depth 3 contributes its 2 non-root proper
  // ancestors {g1, g2} (not root, not g3 itself).
  const g1 = await seedContainer({
    depth: 1,
    organizationId: orgId,
    parentId: root,
  });
  const g2 = await seedContainer({
    depth: 2,
    organizationId: orgId,
    parentId: g1,
  });
  const g3 = await seedContainer({
    depth: 3,
    organizationId: orgId,
    parentId: g2,
  });
  await seedDirectGrant({ containerId: g3, organizationId: orgId });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(2);

  // Multi-linked document spanning root (depth 0) and a depth-1 child adds that
  // depth-1 child itself (+1 -> 3) even though its sibling is at depth 0.
  const rootSibling = await seedContainer({
    depth: 1,
    organizationId: orgId,
    parentId: root,
  });
  const rootMulti = await seedDocumentLinks({
    containerIds: [root, rootSibling],
    organizationId: orgId,
  });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(3);

  // Overlap: multi-linking g2 (already counted as proper ancestor of g3) with
  // a new depth-2 branch root -> m1 -> m2 adds only {m1, m2} (+2 -> 5).
  const m1 = await seedContainer({
    depth: 1,
    organizationId: orgId,
    parentId: root,
  });
  const m2 = await seedContainer({
    depth: 2,
    organizationId: orgId,
    parentId: m1,
  });
  const branchMulti = await seedDocumentLinks({
    containerIds: [g2, m2],
    organizationId: orgId,
  });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(5);

  // Advancing rootMulti to a single link (unlink) drops rootSibling (-1 -> 4),
  // even while the historical 2-link projection rows remain stored.
  await seedDocumentLinks({
    containerIds: [rootSibling],
    documentId: rootMulti.documentId,
    epoch: 2,
    organizationId: orgId,
  });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(4);

  // Purging branchMulti (deleting its access_manifest_heads row while retaining
  // historical projection rows) drops {m1, m2} (-2 -> 2), leaving only {g1, g2}.
  await db
    .delete(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, branchMulti.documentId));
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(2);
});

test("assertOrganizationCarriedRekeyCap admits exactly MAX_ROTATION_CONTAINER_REKEYS and refuses one past it", async () => {
  const orgId = crypto.randomUUID();
  const root = await seedContainer({
    depth: 0,
    organizationId: orgId,
    parentId: null,
  });

  // Seed MAX_ROTATION_CONTAINER_REKEYS distinct depth-1 intermediates, each
  // with a directly granted depth-2 child -> exact boundary (256).
  const intermediates = Array.from(
    { length: MAX_ROTATION_CONTAINER_REKEYS },
    () => crypto.randomUUID(),
  );
  const leaves = Array.from({ length: MAX_ROTATION_CONTAINER_REKEYS }, () =>
    crypto.randomUUID(),
  );
  await db.insert(containers).values([
    ...intermediates.map((id) => ({
      depth: 1,
      id,
      organizationId: orgId,
      parentId: root,
    })),
    ...leaves.map((id, index) => ({
      depth: 2,
      id,
      organizationId: orgId,
      parentId: intermediates[index] ?? root,
    })),
  ]);
  const hashes = leaves.map(() => nextManifestHash());
  await db.insert(accessManifestHeads).values(
    leaves.map((id, index) => ({
      epoch: 1,
      manifestHash: hashes[index] ?? nextManifestHash(),
      objectId: id,
      objectKind: "container" as const,
      organizationId: orgId,
    })),
  );
  await db.insert(accessManifestContainerGrantProjection).values(
    leaves.map((id, index) => ({
      accessLevel: "read",
      containerId: id,
      manifestHash: hashes[index] ?? nextManifestHash(),
      subjectId: crypto.randomUUID(),
      subjectType: "user",
    })),
  );

  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(MAX_ROTATION_CONTAINER_REKEYS);
  await expect(
    db.transaction((tx) => assertOrganizationCarriedRekeyCap(tx, orgId)),
  ).resolves.toBeUndefined();

  // Adding one more structural carry node (via a multi-linked document at
  // depth 1) tips the org to 257 and triggers the coded 409 refusal.
  const overflow = await seedContainer({
    depth: 1,
    organizationId: orgId,
    parentId: root,
  });
  await seedDocumentLinks({
    containerIds: [root, overflow],
    organizationId: orgId,
  });
  expect(
    await db.transaction((tx) => countOrganizationCarriedRekeyNodes(tx, orgId)),
  ).toBe(MAX_ROTATION_CONTAINER_REKEYS + 1);
  await expect(
    db.transaction((tx) => assertOrganizationCarriedRekeyCap(tx, orgId)),
  ).rejects.toMatchObject({
    body: {
      code: CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached,
      error: "Organization carried descendant rekey limit reached",
    },
    status: 409,
  });
});
