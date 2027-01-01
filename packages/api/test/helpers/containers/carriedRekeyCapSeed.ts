import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containers,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { bootstrapRoot } from "../keyingWriterProjectionKit";
import { addOrganizationMember } from "../organizations/organizationMembership";
import { registerAndAuthenticate } from "../registerUser";
import {
  accessManifestFromResponse,
  createChild,
  kekStateFromResponse,
} from "./containerMutationRoutes";

function nextSeedHash(): string {
  return `${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * Seeds one directly granted depth-2 leaf under each container in `parentIds`,
 * making every listed parent a structural carry node (and owed on root rotation).
 */
export async function seedGrantedLeavesUnder(
  organizationId: string,
  parentIds: readonly string[],
): Promise<void> {
  if (parentIds.length === 0) return;
  const leaves = Array.from({ length: parentIds.length }, () =>
    crypto.randomUUID(),
  );
  await db.insert(containers).values(
    leaves.map((id, index) => ({
      depth: 2,
      id,
      organizationId,
      parentId: parentIds[index] ?? null,
    })),
  );
  const hashes = leaves.map(() => nextSeedHash());
  await db.insert(accessManifestHeads).values(
    leaves.map((id, index) => ({
      epoch: 1,
      manifestHash: hashes[index] ?? nextSeedHash(),
      objectId: id,
      objectKind: "container" as const,
      organizationId,
    })),
  );
  await db.insert(accessManifestContainerGrantProjection).values(
    leaves.map((id, index) => ({
      accessLevel: "read",
      containerId: id,
      manifestHash: hashes[index] ?? nextSeedHash(),
      subjectId: crypto.randomUUID(),
      subjectType: "user",
    })),
  );
}

/**
 * Seeds `count` distinct depth-1 intermediates, each with a directly granted
 * depth-2 leaf, contributing exactly `count` structural carry nodes to the org.
 */
export async function seedCarryNodes(
  organizationId: string,
  rootId: string,
  count: number,
): Promise<void> {
  if (count === 0) return;
  const intermediates = Array.from({ length: count }, () =>
    crypto.randomUUID(),
  );
  await db.insert(containers).values(
    intermediates.map((id) => ({
      depth: 1,
      id,
      organizationId,
      parentId: rootId,
    })),
  );
  await seedGrantedLeavesUnder(organizationId, intermediates);
}

export async function manifestHeadHash(
  objectKind: "container" | "document",
  id: string,
): Promise<string | null> {
  const [row] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, objectKind),
        eq(accessManifestHeads.objectId, id),
      ),
    )
    .limit(1);
  return row?.manifestHash ?? null;
}

export async function currentDocumentContainerIds(
  documentId: string,
): Promise<string[]> {
  const rows = await db
    .select({
      containerId: accessManifestDocumentLinkProjection.containerId,
    })
    .from(accessManifestDocumentLinkProjection)
    .innerJoin(
      accessManifestHeads,
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(
          accessManifestHeads.objectId,
          accessManifestDocumentLinkProjection.documentId,
        ),
        eq(
          accessManifestHeads.manifestHash,
          accessManifestDocumentLinkProjection.manifestHash,
        ),
      ),
    )
    .where(eq(accessManifestDocumentLinkProjection.documentId, documentId));
  return rows.map((row) => row.containerId).sort();
}

export async function containerStructureOf(containerId: string) {
  const [row] = await db
    .select({ depth: containers.depth, parentId: containers.parentId })
    .from(containers)
    .where(eq(containers.id, containerId))
    .limit(1);
  return row ?? null;
}

export async function expectCarriedRekeyLimitReached(response: Response) {
  expect(response.status, await response.clone().text()).toBe(409);
  expect(await response.json()).toEqual({
    code: CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached,
    error: "Organization carried descendant rekey limit reached",
  });
}

export async function bootstrapCarryCapOrg(memberCount = 0) {
  const owner = createTestUser();
  const members = Array.from({ length: memberCount }, () => createTestUser());
  for (const user of [owner, ...members]) {
    await registerAndAuthenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const organizationId = String(
    Reflect.get(root.bundle.state, "organizationId"),
  );
  for (const member of members) {
    await addOrganizationMember({ actor: owner, member, organizationId });
  }
  return { members, organizationId, owner, root };
}

export async function createChildWithState(
  input: Parameters<typeof createChild>[0],
) {
  const response = await createChild(input);
  return {
    bundle: accessManifestFromResponse(response),
    containerId: response.containerId,
    kekState: kekStateFromResponse(response),
    response,
  };
}

export async function createMidAndLeaf(
  root: Awaited<ReturnType<typeof bootstrapRoot>>,
  signer: Parameters<typeof createChild>[0]["signer"],
) {
  const mid = await createChildWithState({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer,
  });
  const leaf = await createChildWithState({
    parent: mid.bundle,
    parentContainerPath: [root.bundle, mid.bundle],
    parentKekState: mid.kekState,
    signer,
  });
  return { leaf, mid };
}
