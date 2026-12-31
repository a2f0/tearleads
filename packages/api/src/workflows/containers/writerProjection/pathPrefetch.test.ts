import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  accessManifests,
  containers,
} from "@tearleads/api-shared/schema";
import { CONTAINER_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import { createOwnedTree } from "../../../../test/helpers/containers/ownedContainerTree";
import {
  getAccessManifestBundle,
  getContainerAncestorPathRowsWithBundles,
} from "../../../access/read/accessManifestStore";
import { runQueryContainerWriterProjectionsWorkflow } from "../queryWriterProjections";
import {
  resolveContainerAccessProjection,
  resolveContainerAccessProjectionBatch,
} from "../writerProjection";
import { prefetchContainerAccessPaths } from "./accessPaths";
import { createContainerWriterProjectionContext } from "./context";

async function singleError(containerId: string, userId: string) {
  try {
    await resolveContainerAccessProjection({
      containerId,
      executor: db,
      minimumAccessLevel: "read",
      userId,
    });
  } catch (error) {
    return error;
  }
  throw new Error("Expected the single walk to fail");
}

test("the prefetched batch walk refuses missing rows and heads as the single walk does", async () => {
  const organizationId = crypto.randomUUID();
  const orphanId = crypto.randomUUID();
  const headlessId = crypto.randomUUID();
  const unknownId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(containers).values([
    { id: orphanId, organizationId, parentId: crypto.randomUUID() },
    { id: headlessId, organizationId, parentId: null },
  ]);
  try {
    const results = await resolveContainerAccessProjectionBatch({
      containerIds: [orphanId, headlessId, unknownId],
      executor: db,
      minimumAccessLevel: "read",
      userId,
    });
    const expected = {
      [orphanId]: { message: "Container path ancestor not found", status: 409 },
      [headlessId]: { message: "Container manifest head missing", status: 409 },
      [unknownId]: {
        code: CONTAINER_NOT_FOUND_ERROR_CODE,
        message: "Container not found",
        status: 404,
      },
    };
    for (const [containerId, refusal] of Object.entries(expected)) {
      const result = results.get(containerId);
      if (result?.status !== "rejected") throw new Error("Expected a refusal");
      expect(result.reason).toMatchObject(refusal);
      expect(await singleError(containerId, userId)).toEqual(result.reason);
    }
  } finally {
    await db
      .delete(containers)
      .where(inArray(containers.id, [orphanId, headlessId]));
  }
});

test("the path prefetch reads ids in chunks of 500 and caches only rows it found", async () => {
  const containerIds = Array.from({ length: 600 }, () => crypto.randomUUID());
  const context = createContainerWriterProjectionContext(db);
  const counter = { statements: 0 };
  await withDatabaseStatementCounter(counter, () =>
    prefetchContainerAccessPaths(context, containerIds),
  );
  expect(counter.statements).toBe(2);
  expect(context.containerPathRowById.size).toBe(0);
  expect(context.currentManifestBundleByContainerId.size).toBe(0);
});

test("the single access walk uses one recursive path read regardless of depth", async () => {
  const tree = await createOwnedTree(0);
  try {
    let containerId = tree.rootId;
    const counts: number[] = [];
    for (let depth = 1; depth <= 4; depth += 1) {
      const resolve = () =>
        resolveContainerAccessProjection({
          containerId,
          executor: db,
          minimumAccessLevel: "read",
          userId: tree.owner.userId,
        });
      const expected = await resolve();
      const counter = { statements: 0 };
      const actual = await withDatabaseStatementCounter(counter, resolve);
      expect(actual).toEqual(expected);
      expect(actual.path).toHaveLength(depth);
      console.info("single-access", { depth, statements: counter.statements });
      counts.push(counter.statements);
      if (depth < 4) containerId = await tree.createChild(containerId);
    }
    expect(new Set(counts).size).toBe(1);
    expect(counts[0]).toBeLessThanOrEqual(8);
  } finally {
    tree.close();
  }
}, 180_000);

test("ancestor path reads stop at maxDepth, break cycles, ignore invalid UUIDs, and return null bundles for missing heads or manifests", async () => {
  const organizationId = crypto.randomUUID();
  const cycleA = crypto.randomUUID();
  const cycleB = crypto.randomUUID();
  const headlessId = crypto.randomUUID();
  const danglingManifestId = crypto.randomUUID();
  const level1 = crypto.randomUUID();
  const level2 = crypto.randomUUID();
  const level3 = crypto.randomUUID();

  await db.insert(containers).values([
    { id: cycleA, organizationId, parentId: cycleB },
    { id: cycleB, organizationId, parentId: cycleA },
    { id: headlessId, organizationId: crypto.randomUUID(), parentId: null },
    {
      id: danglingManifestId,
      organizationId: crypto.randomUUID(),
      parentId: null,
    },
    { id: level1, organizationId, parentId: null },
    { id: level2, organizationId, parentId: level1 },
    { id: level3, organizationId, parentId: level2 },
  ]);
  await db.insert(accessManifestHeads).values({
    epoch: 1,
    manifestHash: `missing-manifest-${crypto.randomUUID()}`,
    objectId: danglingManifestId,
    objectKind: "container",
    organizationId,
  });

  try {
    // Cycle guard + invalid UUID dropping
    const cycleRows = await getContainerAncestorPathRowsWithBundles(
      db,
      ["not-a-uuid", cycleA],
      10,
    );
    expect(cycleRows.map((row) => row.container.id).sort()).toEqual(
      [cycleA, cycleB].sort(),
    );
    expect(cycleRows.every((row) => row.bundle === null)).toBe(true);

    // maxDepth bound stops at 2 levels (level3 -> level2, omitting level1)
    const boundedRows = await getContainerAncestorPathRowsWithBundles(
      db,
      [level3],
      2,
    );
    expect(boundedRows.map((row) => row.container.id).sort()).toEqual(
      [level2, level3].sort(),
    );

    // Missing head and dangling head both preserve container row with bundle: null
    const partialRows = await getContainerAncestorPathRowsWithBundles(
      db,
      [headlessId, danglingManifestId],
      4,
    );
    expect(partialRows).toHaveLength(2);
    for (const row of partialRows) {
      expect(row.bundle).toBeNull();
    }
  } finally {
    await db
      .delete(accessManifestHeads)
      .where(eq(accessManifestHeads.objectId, danglingManifestId));
    await db
      .delete(containers)
      .where(
        inArray(containers.id, [
          cycleA,
          cycleB,
          headlessId,
          danglingManifestId,
          level1,
          level2,
          level3,
        ]),
      );
  }
});

async function headManifestHash(containerId: string): Promise<string> {
  const [head] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, "container"),
        eq(accessManifestHeads.objectId, containerId),
      ),
    );
  if (!head) throw new Error("Expected a container head");
  return head.manifestHash;
}

test("an unreadable or incomplete bundle refuses only its own containers in a prefetched batch", async () => {
  const tree = await createOwnedTree(0);
  try {
    const healthy = await tree.createChild(tree.rootId);
    const malformed = await tree.createChild(tree.rootId);
    const malformedChild = await tree.createChild(malformed);
    const incomplete = await tree.createChild(tree.rootId);
    await db
      .update(accessManifests)
      .set({ state: [] })
      .where(
        eq(accessManifests.manifestHash, await headManifestHash(malformed)),
      );
    const incompleteHash = await headManifestHash(incomplete);
    await db
      .update(accessManifests)
      .set({ eventHash: `missing-${crypto.randomUUID()}` })
      .where(eq(accessManifests.manifestHash, incompleteHash));
    // An orphan whose walk stops at its missing parent, before its head.
    const orphan = crypto.randomUUID();
    await db.insert(containers).values({
      id: orphan,
      organizationId: tree.organizationId,
      parentId: crypto.randomUUID(),
    });
    await db.insert(accessManifestHeads).values({
      epoch: 1,
      manifestHash: incompleteHash,
      objectId: orphan,
      objectKind: "container",
      organizationId: tree.organizationId,
    });

    const userId = tree.owner.userId;
    const results = await resolveContainerAccessProjectionBatch({
      containerIds: [tree.rootId, healthy, malformed, malformedChild, orphan],
      executor: db,
      minimumAccessLevel: "read",
      userId,
    });
    expect(results.get(tree.rootId)?.status).toBe("fulfilled");
    expect(results.get(healthy)?.status).toBe("fulfilled");
    for (const containerId of [malformed, malformedChild, orphan]) {
      const result = results.get(containerId);
      if (result?.status !== "rejected") throw new Error("Expected a refusal");
      expect(await singleError(containerId, userId)).toEqual(result.reason);
    }

    // A missing event fails the batch as the walk that reaches it always has,
    // not earlier: the prefetch leaves the bundle for that walk to reload.
    const single = await singleError(incomplete, userId);
    await expect(
      resolveContainerAccessProjectionBatch({
        containerIds: [healthy, incomplete],
        executor: db,
        minimumAccessLevel: "read",
        userId,
      }),
    ).rejects.toEqual(single);

    // A manifest whose content was tampered so it no longer matches manifestHash
    // is memoized only as unverified storage representation inside a transaction:
    // both the prefetched walk and a follow-up walk in the same transaction
    // verify the hash and reject with 409.
    const tampered = await tree.createChild(tree.rootId);
    const tamperedHash = await headManifestHash(tampered);
    await db
      .update(accessManifests)
      .set({ structuralHash: "tampered-structural-hash" })
      .where(eq(accessManifests.manifestHash, tamperedHash));
    await db.transaction(async (tx) => {
      const batch = await resolveContainerAccessProjectionBatch({
        containerIds: [healthy, tampered],
        executor: tx,
        minimumAccessLevel: "read",
        userId,
      });
      expect(batch.get(healthy)?.status).toBe("fulfilled");
      expect(batch.get(tampered)).toMatchObject({
        status: "rejected",
        reason: { status: 409 },
      });
      // Memo holds raw row by hash, yet verification still rejects it on reuse.
      expect(await getAccessManifestBundle(tamperedHash, tx)).not.toBeNull();
      await expect(
        resolveContainerAccessProjection({
          containerId: tampered,
          executor: tx,
          minimumAccessLevel: "read",
          userId,
        }),
      ).rejects.toMatchObject({ status: 409 });
    });
    const queried = await runQueryContainerWriterProjectionsWorkflow(db, {
      containerIds: [tampered],
      userId,
    });
    expect(queried.results).toEqual([
      expect.objectContaining({
        containerId: tampered,
        failure: expect.objectContaining({ status: 409 }),
      }),
    ]);
  } finally {
    tree.close();
  }
}, 180_000);
