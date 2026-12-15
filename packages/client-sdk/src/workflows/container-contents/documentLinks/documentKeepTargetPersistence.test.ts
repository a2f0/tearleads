import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { reassignContainerDocumentsInTransaction } from "../../../data/persistence/container-contents/containerDocumentReassignment";
import { DocumentContainerProjectionRepository as Links } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { discardLinkIntentsForRemovedContainers } from "../../../data/persistence/container-contents/documentLinkRemovalRepair";
import {
  type DocumentMoveIntentRecord,
  DocumentMoveIntentRepository,
} from "../../../data/persistence/container-contents/documentMoveIntentPersistence";
import { sqlDocumentsPersistence as documents } from "../../../data/persistence/documents/documentsPersistence";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { resolveContainerDocumentMoveUnlinkIds } from "../documentMove/documentMoveUnlinkIds";

const DOC = { documentId: "doc-keep", localId: "local-keep" } as const;

async function withKeepIntent(
  name: string,
  run: (ctx: {
    execSql: ExecSql;
    intentId: string;
    repo: DocumentMoveIntentRepository;
  }) => Promise<void>,
): Promise<void> {
  const { execSql, close } = await createTestExecSql(name);
  try {
    const repo = new DocumentMoveIntentRepository(execSql);
    await repo.enqueueMoveIntent({
      ...DOC,
      replaceLinkedContainers: true,
      sourceContainerId: "old-folder",
      targetContainerId: "dest-folder",
    });
    const [intent] = await repo.listPendingMoveIntents();
    if (!intent) throw new Error("Expected seeded replace move intent");
    await execSql(
      `INSERT INTO document_intent_link_targets (intent_id, container_id, operation)
       VALUES (?, ?, 'keep')`,
      [intent.id, "kept-folder"],
    );
    await run({ execSql, intentId: intent.id, repo });
  } finally {
    close();
  }
}

const readTargets = (execSql: ExecSql) =>
  execSql(
    `SELECT container_id AS containerId, operation
       FROM document_intent_link_targets
      ORDER BY container_id ASC`,
  );

const replayUnlinks = (
  intent: DocumentMoveIntentRecord | undefined,
  linked: readonly string[],
) =>
  resolveContainerDocumentMoveUnlinkIds({
    additionalLinkContainerIds: intent?.additionalLinkContainerIds,
    currentContainerId: "old-folder",
    linkedContainerIds: linked,
    removedLinkContainerIds: intent?.removedLinkContainerIds,
    replaceLinkedContainers: intent?.replaceLinkedContainers,
    targetContainerId: intent?.targetContainerId ?? "dest-folder",
  });

test("keep targets stay retained across replay, link, unlink, and moves", () =>
  withKeepIntent("keep-targets-coalesce", async ({ execSql, repo }) => {
    const [seeded] = await repo.listPendingMoveIntents();
    expect(seeded).toMatchObject({
      additionalLinkContainerIds: ["kept-folder"],
      replaceLinkedContainers: true,
      targetContainerId: "dest-folder",
    });
    expect(
      replayUnlinks(seeded, ["old-folder", "kept-folder", "dest-folder"]),
    ).toEqual(["old-folder"]);

    await repo.enqueueLinkIntent({
      ...DOC,
      sourceContainerId: "dest-folder",
      targetContainerId: "added-folder",
    });
    expect(await readTargets(execSql)).toEqual([
      { containerId: "added-folder", operation: "link" },
      { containerId: "kept-folder", operation: "keep" },
    ]);

    await repo.enqueueUnlinkIntent({
      ...DOC,
      removedContainerId: "added-folder",
      sourceContainerId: "dest-folder",
      targetContainerId: "dest-folder",
    });
    expect(await readTargets(execSql)).toEqual([
      { containerId: "added-folder", operation: "unlink" },
      { containerId: "kept-folder", operation: "keep" },
    ]);
    const [afterUnlink] = await repo.listPendingMoveIntents();
    expect(
      replayUnlinks(afterUnlink, ["old-folder", "kept-folder", "added-folder"]),
    ).toEqual(["old-folder", "added-folder"]);

    await repo.enqueueMoveIntent({
      ...DOC,
      sourceContainerId: "dest-folder",
      targetContainerId: "other-folder",
    });
    expect(await readTargets(execSql)).toEqual([
      { containerId: "added-folder", operation: "unlink" },
      { containerId: "dest-folder", operation: "unlink" },
      { containerId: "kept-folder", operation: "keep" },
    ]);

    await repo.enqueueMoveIntent({
      ...DOC,
      replaceLinkedContainers: true,
      sourceContainerId: "other-folder",
      targetContainerId: "trash-folder",
    });
    expect(await readTargets(execSql)).toEqual([]);
  }));

test("container reassignment retargets keep rows to link on the destination", () =>
  withKeepIntent("keep-targets-reassign", async ({ execSql, repo }) => {
    await documents.ensureSchema(execSql);
    await getClientSQLitePersistenceRuntime(execSql).transaction((tx) =>
      reassignContainerDocumentsInTransaction({
        fromContainerId: "kept-folder",
        toContainerId: "reassigned-folder",
        tx,
        updatedAt: new Date().toISOString(),
      }),
    );
    expect(await readTargets(execSql)).toEqual([
      { containerId: "reassigned-folder", operation: "link" },
    ]);
    expect((await repo.listPendingMoveIntents())[0]).toMatchObject({
      additionalLinkContainerIds: ["reassigned-folder"],
      replaceLinkedContainers: true,
    });
  }));

test("discarding a replace move drops keep-only targets instead of stranding a link intent", () =>
  withKeepIntent(
    "keep-targets-discard-move",
    async ({ execSql, intentId, repo }) => {
      await documents.ensureSchema(execSql);
      await new Links(execSql).replaceDocumentLinks(
        "doc-keep",
        ["kept-folder", "dest-folder"],
        { moveIntentId: intentId },
      );
      await getClientSQLitePersistenceRuntime(execSql).transaction((tx) =>
        discardLinkIntentsForRemovedContainers({
          containerIds: ["dest-folder"],
          tx,
        }),
      );
      expect(await repo.listPendingMoveIntents()).toEqual([]);
      expect(await readTargets(execSql)).toEqual([]);
    },
  ));
