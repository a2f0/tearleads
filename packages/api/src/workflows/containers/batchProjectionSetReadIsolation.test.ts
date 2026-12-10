import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  accessManifests,
  containerKeyEpochs,
  containerKeyWraps,
  documentContentKeyEpochs,
  documentContentKeyTargets,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray } from "drizzle-orm";
import { createEncryptedColdDocument } from "../../../test/helpers/coldSdkRematerialization";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import { runQueryDocumentWriterProjectionsWorkflow } from "../documents/queryWriterProjections";
import { runQueryContainerWriterProjectionsWorkflow } from "./queryWriterProjections";

type OwnedTree = Awaited<ReturnType<typeof createOwnedTree>>;

async function documentHeadHash(documentId: string): Promise<string> {
  const [head] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(accessManifestHeads.objectId, documentId),
      ),
    );
  if (!head) throw new Error("Expected a document head");
  return head.manifestHash;
}

/** One way to damage a document's stored rows, per set read of the batch. */
const documentDamage = {
  /** The head set read finds no row. */
  headless: (documentId: string) =>
    db
      .delete(accessManifestHeads)
      .where(
        and(
          eq(accessManifestHeads.objectKind, "document"),
          eq(accessManifestHeads.objectId, documentId),
        ),
      ),
  /** The bundle set read finds no manifest for the head. */
  bundleless: async (documentId: string) =>
    db
      .delete(accessManifests)
      .where(
        eq(accessManifests.manifestHash, await documentHeadHash(documentId)),
      ),
  /** The KEK target set read finds a head without links. */
  linkless: async (documentId: string) =>
    db
      .delete(accessManifestDocumentLinkProjection)
      .where(
        eq(
          accessManifestDocumentLinkProjection.manifestHash,
          await documentHeadHash(documentId),
        ),
      ),
  /** The latest-bundle set read finds no epoch. */
  keyless: async (documentId: string) => {
    const epochs = await db
      .select({ id: documentContentKeyEpochs.id })
      .from(documentContentKeyEpochs)
      .where(eq(documentContentKeyEpochs.documentId, documentId));
    const epochIds = epochs.map((epoch) => epoch.id);
    await db
      .delete(documentContentKeyTargets)
      .where(
        inArray(documentContentKeyTargets.documentContentKeyEpochId, epochIds),
      );
    await db
      .delete(documentContentKeyEpochs)
      .where(inArray(documentContentKeyEpochs.id, epochIds));
  },
} as const;

type DocumentDamage = keyof typeof documentDamage;
const DAMAGES = Object.keys(documentDamage) as DocumentDamage[];

/** The union KEK resolution fails on this container; each document falls back. */
async function dropContainerKeyEpochs(containerId: string): Promise<void> {
  const epochs = await db
    .select({ id: containerKeyEpochs.id })
    .from(containerKeyEpochs)
    .where(eq(containerKeyEpochs.containerId, containerId));
  const epochIds = epochs.map((epoch) => epoch.id);
  await db
    .delete(containerKeyWraps)
    .where(inArray(containerKeyWraps.containerKeyEpochId, epochIds));
  await db
    .delete(containerKeyEpochs)
    .where(inArray(containerKeyEpochs.id, epochIds));
}

async function createFolders(tree: OwnedTree, count: number) {
  const folderIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    folderIds.push(await tree.createChild(tree.rootId));
  }
  return folderIds;
}

function failureOf(item: object): unknown {
  if ("failure" in item) return item.failure;
  return "metadataDocumentFailure" in item
    ? { metadataDocument: item.metadataDocumentFailure }
    : null;
}

test("a container the batch set reads cannot serve is refused alone, as its own request refuses it", async () => {
  const tree = await createOwnedTree(0);
  const stranger = await createOwnedTree(0);
  try {
    const userId = tree.owner.userId;
    const query = async (containerIds: readonly string[]) =>
      (
        await runQueryContainerWriterProjectionsWorkflow(db, {
          containerIds,
          includeMetadataDocument: true,
          userId,
        })
      ).results;
    const [healthy, sibling, epochless, ...damaged] = await createFolders(
      tree,
      3 + DAMAGES.length,
    );
    if (!healthy || !sibling || !epochless) throw new Error("Expected folders");
    const containerIds = [
      healthy,
      ...damaged,
      crypto.randomUUID(),
      epochless,
      stranger.rootId,
      sibling,
    ];
    const before = await query(containerIds);
    for (const [index, damage] of DAMAGES.entries()) {
      const item = before.find((entry) => entry.containerId === damaged[index]);
      if (!item || "failure" in item || !item.metadataDocument)
        throw new Error("Expected a metadata document before the damage");
      await documentDamage[damage](item.metadataDocument.documentId);
    }
    await dropContainerKeyEpochs(epochless);

    const batch = await query(containerIds);
    expect(batch.map((item) => item.containerId)).toEqual(containerIds);
    expect(batch.map(failureOf)).toEqual([
      null,
      {
        metadataDocument: {
          code: "document_projection_head_missing",
          error: "Document manifest head missing",
          status: 409,
        },
      },
      {
        metadataDocument: {
          code: "document_projection_state_invalid",
          error: "Document manifest bundle missing",
          status: 409,
        },
      },
      {
        metadataDocument: {
          code: "document_projection_kek_targets_unavailable",
          error: "Document link-set manifest has no linked containers",
          status: 409,
        },
      },
      {
        metadataDocument: {
          code: "document_projection_content_key_bundle_missing",
          error: "Document content-key bundle missing",
          status: 409,
        },
      },
      {
        code: "container_not_found",
        error: "Container not found",
        status: 404,
      },
      {
        code: "container_projection_state_invalid",
        error: "Container KEK epoch missing",
        status: 409,
      },
      { error: "Forbidden", status: 403 },
      null,
    ]);
    // The undamaged containers are served what they were before the damage.
    expect(batch[0]).toEqual(before[0]);
    expect(batch.at(-1)).toEqual(before.at(-1));
    // No item's result depends on its neighbors, in any order.
    for (const item of batch) {
      expect(await query([item.containerId])).toEqual([item]);
    }
    expect(await query([...containerIds].reverse())).toEqual(
      [...batch].reverse(),
    );
  } finally {
    stranger.close();
    tree.close();
  }
}, 300_000);

test("a document the batch set reads cannot serve is refused alone, as its own request refuses it", async () => {
  const tree = await createOwnedTree(0);
  const stranger = await createOwnedTree(0);
  try {
    const userId = tree.owner.userId;
    const query = async (documentIds: readonly string[]) =>
      (
        await runQueryDocumentWriterProjectionsWorkflow(db, {
          documentIds,
          userId,
        })
      ).results;
    const folderIds = await createFolders(tree, 3 + DAMAGES.length);
    const created: string[] = [];
    for (const containerId of folderIds) {
      const { documentId } = await createEncryptedColdDocument({
        containerId,
        organizationId: tree.organizationId,
        owner: tree.owner,
      });
      created.push(documentId);
    }
    const foreign = await createEncryptedColdDocument({
      containerId: stranger.rootId,
      organizationId: stranger.organizationId,
      owner: stranger.owner,
    });
    const [healthy, sibling, epochless, ...damaged] = created;
    const epochlessFolder = folderIds[2];
    if (!healthy || !sibling || !epochless || !epochlessFolder)
      throw new Error("Expected documents");
    const documentIds = [
      healthy,
      ...damaged,
      crypto.randomUUID(),
      epochless,
      foreign.documentId,
      sibling,
    ];
    const before = await query(documentIds);
    for (const [index, damage] of DAMAGES.entries()) {
      const documentId = damaged[index];
      if (!documentId) throw new Error("Expected a document to damage");
      await documentDamage[damage](documentId);
    }
    await dropContainerKeyEpochs(epochlessFolder);

    const batch = await query(documentIds);
    expect(batch.map((item) => item.documentId)).toEqual(documentIds);
    expect(batch.map(failureOf)).toEqual([
      null,
      {
        code: "document_projection_head_missing",
        error: "Document manifest head missing",
        status: 409,
      },
      {
        code: "document_projection_state_invalid",
        error: "Document manifest bundle missing",
        status: 409,
      },
      {
        code: "document_projection_kek_targets_unavailable",
        error: "Document link-set manifest has no linked containers",
        status: 409,
      },
      {
        code: "document_projection_content_key_bundle_missing",
        error: "Document content-key bundle missing",
        status: 409,
      },
      {
        code: "document_not_found",
        error: "Document not found",
        status: 404,
      },
      {
        code: "document_projection_kek_targets_unavailable",
        error: `Container KEK epoch missing for container ${epochlessFolder}`,
        status: 409,
      },
      { error: "Forbidden", status: 403 },
      null,
    ]);
    expect(batch[0]).toEqual(before[0]);
    expect(batch.at(-1)).toEqual(before.at(-1));
    for (const item of batch) {
      expect(await query([item.documentId])).toEqual([item]);
    }
    expect(await query([...documentIds].reverse())).toEqual(
      [...batch].reverse(),
    );
  } finally {
    stranger.close();
    tree.close();
  }
}, 300_000);

test("a retained manifest that does not convert refuses only the items whose key history reaches it", async () => {
  const tree = await createOwnedTree(1);
  try {
    const userId = tree.owner.userId;
    const member = tree.members[0];
    const [healthy, shared] = await createFolders(tree, 2);
    if (!member || !healthy || !shared) throw new Error("Expected fixtures");
    const documentIds: string[] = [];
    for (const containerId of [healthy, shared]) {
      const { documentId } = await createEncryptedColdDocument({
        containerId,
        organizationId: tree.organizationId,
        owner: tree.owner,
      });
      documentIds.push(documentId);
    }
    // The share gives the folder a second manifest, so its first is history.
    await tree.share(shared, member.userId);
    const containers = async (containerIds: readonly string[]) =>
      (
        await runQueryContainerWriterProjectionsWorkflow(db, {
          containerIds,
          includeMetadataDocument: true,
          userId,
        })
      ).results;
    const documents = async (ids: readonly string[]) =>
      (
        await runQueryDocumentWriterProjectionsWorkflow(db, {
          documentIds: ids,
          userId,
        })
      ).results;
    // Record the head's verification marker: its access walk then passes
    // without the history that only the key walk reads.
    const before = {
      containers: await containers([healthy, shared]),
      documents: await documents(documentIds),
    };
    for (const item of [...before.containers, ...before.documents]) {
      expect(failureOf(item)).toBeNull();
    }
    const updated = await db
      .update(accessManifests)
      .set({ state: [] })
      .where(
        and(
          eq(accessManifests.objectKind, "container"),
          eq(accessManifests.objectId, shared),
          eq(accessManifests.epoch, 1),
        ),
      )
      .returning({ manifestHash: accessManifests.manifestHash });
    expect(updated).toHaveLength(1);

    const refusal = {
      error: "Container manifest state is invalid",
      status: 409,
    };
    const containerBatch = await containers([healthy, shared]);
    expect<unknown>(containerBatch).toEqual([
      before.containers[0],
      {
        containerId: shared,
        failure: { ...refusal, code: "container_projection_state_invalid" },
      },
    ]);
    const documentBatch = await documents(documentIds);
    expect<unknown>(documentBatch).toEqual([
      before.documents[0],
      {
        documentId: documentIds[1],
        failure: {
          code: "document_projection_kek_targets_unavailable",
          error: `Container KEK epoch is stale for container ${shared}`,
          status: 409,
        },
      },
    ]);
    for (const item of containerBatch) {
      expect(await containers([item.containerId])).toEqual([item]);
    }
    for (const item of documentBatch) {
      expect(await documents([item.documentId])).toEqual([item]);
    }
  } finally {
    tree.close();
  }
}, 300_000);
