import { expect, test } from "bun:test";
import {
  db,
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { documentManifestObservations } from "@tearleads/api-shared/schema";
import { and, eq, inArray } from "drizzle-orm";
import { createEncryptedColdDocument } from "../../../test/helpers/coldSdkRematerialization";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import { getCurrentDocumentHeadsWithObservations } from "../../access/read/accessManifestStore";
import {
  getDocumentWithCurrentHeadAndLinks,
  resolveCurrentDocumentKekTargetsBatch,
} from "../../access/read/documentKekTargets";
import { runQueryDocumentWriterProjectionsWorkflow } from "../documents/queryWriterProjections";
import { runQueryContainerWriterProjectionsWorkflow } from "./queryWriterProjections";

const ITEMS = 8;

async function counted<T>(work: () => Promise<T>) {
  const counter = { statements: 0 };
  const result = await withDatabaseStatementCounter(counter, work);
  return { result, statements: counter.statements };
}

test("batch writer projections read each kind of row once, however many items they name", async () => {
  const tree = await createOwnedTree(0);
  try {
    const userId = tree.owner.userId;
    const folderIds: string[] = [];
    const documentIds: string[] = [];
    // Every document sits in its own folder, so no item rides on rows another
    // item's walk already cached.
    for (let index = 0; index < ITEMS; index += 1) {
      const folderId = await tree.createChild(tree.rootId);
      folderIds.push(folderId);
      const { documentId } = await createEncryptedColdDocument({
        containerId: folderId,
        organizationId: tree.organizationId,
        owner: tree.owner,
      });
      documentIds.push(documentId);
    }
    const containers = (containerIds: readonly string[]) =>
      counted(() =>
        runQueryContainerWriterProjectionsWorkflow(db, {
          containerIds,
          includeMetadataDocument: true,
          userId,
        }),
      );
    const documents = (ids: readonly string[]) =>
      counted(() =>
        runQueryDocumentWriterProjectionsWorkflow(db, {
          documentIds: ids,
          userId,
        }),
      );
    // Warm the verification markers and observations the first walks record.
    await containers(folderIds);
    await documents(documentIds);

    const oneContainer = await containers(folderIds.slice(0, 1));
    const allContainers = await containers(folderIds);
    const oneDocument = await documents(documentIds.slice(0, 1));
    const allDocuments = await documents(documentIds);
    console.info("batch-projection-slope", {
      containers: [oneContainer.statements, allContainers.statements],
      documents: [oneDocument.statements, allDocuments.statements],
    });
    // Measured on PGlite and PostgreSQL: 18 statements for one container or
    // eight (20 with PostgreSQL's transaction controls), and the same for
    // documents. Before the set reads each further container cost 11
    // statements and each further document 14: 96 and 117 for eight. A
    // batch of one cost 19 while each document's head was read twice.
    const txControls = getDefaultApiDatabaseKind() === "postgres" ? 2 : 0;
    expect(oneContainer.statements).toBeLessThanOrEqual(18 + txControls);
    expect(oneDocument.statements).toBeLessThanOrEqual(18 + txControls);
    expect(allContainers.statements - oneContainer.statements).toBeLessThan(2);
    expect(allDocuments.statements - oneDocument.statements).toBeLessThan(2);

    // The batch serves each item exactly what its own request serves.
    expect(
      allContainers.result.results.map((item) => item.containerId),
    ).toEqual(folderIds);
    for (const item of allContainers.result.results) {
      if ("failure" in item) throw new Error("Expected a container projection");
      expect(item.metadataDocument?.documentId).toBeString();
      const single = await containers([item.containerId]);
      expect<unknown>(single.result.results).toEqual([item]);
    }
    expect(allDocuments.result.results.map((item) => item.documentId)).toEqual(
      documentIds,
    );
    for (const item of allDocuments.result.results) {
      if ("failure" in item) throw new Error("Expected a document projection");
      const single = await documents([item.documentId]);
      expect<unknown>(single.result.results).toEqual([item]);
    }

    // Every newly served head is recorded by one insert for the whole batch.
    const observed = and(
      eq(documentManifestObservations.userId, userId),
      inArray(documentManifestObservations.documentId, documentIds),
    );
    await db.delete(documentManifestObservations).where(observed);
    const unobserved = await documents(documentIds);
    expect(unobserved.result.results).toEqual(allDocuments.result.results);
    expect(unobserved.statements - allDocuments.statements).toBe(1);
    expect(
      await db
        .select({ documentId: documentManifestObservations.documentId })
        .from(documentManifestObservations)
        .where(observed),
    ).toHaveLength(ITEMS);

    // One statement reads what the head-and-links read and the observation
    // check each read alone, and the KEK targets resolve from it unread.
    const heads = await getCurrentDocumentHeadsWithObservations(
      documentIds,
      userId,
      db,
    );
    for (const documentId of documentIds) {
      const { observed, ...held } = heads.get(documentId) ?? {};
      expect(observed).toBe(true);
      expect<unknown>(held).toEqual(
        (await getDocumentWithCurrentHeadAndLinks(documentId, db)).current,
      );
    }
    const strangerHeads = await getCurrentDocumentHeadsWithObservations(
      documentIds,
      crypto.randomUUID(),
      db,
    );
    expect([...strangerHeads.values()].map((head) => head.observed)).toEqual(
      documentIds.map(() => false),
    );
    const resolveTargets = (
      held?: Parameters<typeof resolveCurrentDocumentKekTargetsBatch>[3],
    ) =>
      counted(() =>
        resolveCurrentDocumentKekTargetsBatch(documentIds, db, true, held),
      );
    const read = await resolveTargets();
    const held = await resolveTargets(heads);
    const [firstId] = documentIds;
    const firstHead = firstId === undefined ? undefined : heads.get(firstId);
    if (firstId === undefined || !firstHead) throw new Error("Expected a head");
    const partlyHeld = await resolveTargets(new Map([[firstId, firstHead]]));
    expect(held.result).toEqual(read.result);
    expect(partlyHeld.result).toEqual(read.result);
    expect(read.statements - held.statements).toBe(1);
    expect(partlyHeld.statements).toBe(read.statements);
  } finally {
    tree.close();
  }
}, 300_000);
