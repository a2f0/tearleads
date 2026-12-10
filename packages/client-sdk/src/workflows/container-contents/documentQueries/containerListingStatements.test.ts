import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { countingExecSql } from "../../../../test/helpers/data/statementCounting";
import { sqlContainerContentsPersistence as containers } from "../../../data/persistence/container-contents/containerContentsPersistence";
import { selectContainerMetadataRecord } from "../../../data/persistence/container-contents/containerMetadataRows";
import { loadContainers } from "../../../data/persistence/container-contents/containerPersistence";
import { DocumentMoveIntentRepository } from "../../../data/persistence/container-contents/documentMoveIntentPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { LOCAL_INTENT_LANES } from "../../../data/sqlite/schema";
import { createExecSql, type ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  saveTestDocument,
  saveTestSyncedContainer,
} from "./documentQueries.testFixtures";
import { createContainerDocumentQueriesFromRuntime } from "./index";

const intents = (execSql: ExecSql) => new DocumentMoveIntentRepository(execSql);

test("the container listing reads every container and its metadata in one statement", async () => {
  const { close, execSql } = await createTestExecSql("container-listing-count");
  try {
    await containers.ensureSchema(execSql);
    for (let index = 0; index < 24; index += 1)
      await saveTestSyncedContainer({
        execSql,
        id: `folder-${String(index).padStart(2, "0")}`,
        metadataUpdates: index % 2 === 0 ? `snapshot-${index}` : "",
        name: index % 3 === 0 ? `Folder ${index}` : `folder ${index}`,
        organizationId: "org",
        parentId: index === 0 ? null : "folder-00",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
    // A container whose metadata row is gone lists with a null record.
    await execSql(
      "DELETE FROM documents WHERE app_kind = 'container-metadata' AND local_id = ?",
      ["folder-05"],
    );
    const counted = countingExecSql(execSql);
    let listed: Awaited<ReturnType<typeof containers.loadContainers>> = [];
    // One joined read (was 1 + N: 25 at 24 containers).
    expect(
      await counted.count(async () => {
        listed = await containers.loadContainers(counted.execSql);
      }),
    ).toBe(1);
    const reference = await Promise.all(
      (await loadContainers(execSql)).map(async (container) => ({
        container,
        record: await selectContainerMetadataRecord(execSql, container.id),
      })),
    );
    expect(listed).toEqual(reference);
    expect(listed).toHaveLength(24);
    expect(
      listed.find((entry) => entry.container.id === "folder-05")?.record,
    ).toBeNull();
  } finally {
    close();
  }
});

test("pending placement intents load their link targets in one read", async () => {
  const { close, execSql } = await createTestExecSql("move-intent-link-count");
  try {
    for (let index = 0; index < 17; index += 1) {
      const base = {
        documentId: `remote-${index}`,
        localId: `local-${index}`,
        sourceContainerId: "source",
      };
      for (const targetContainerId of ["one", "two"])
        await intents(execSql).enqueueLinkIntent({
          ...base,
          targetContainerId,
        });
      if (index % 4 === 0)
        await intents(execSql).enqueueUnlinkIntent({
          ...base,
          removedContainerId: "one",
          targetContainerId: "source",
        });
    }
    const counted = countingExecSql(execSql);
    await intents(counted.execSql).listPendingMoveIntents();
    let listed: Awaited<
      ReturnType<DocumentMoveIntentRepository["listPendingMoveIntents"]>
    > = [];
    // One read under the mutation lock carries every intent's link targets
    // (was BEGIN, the intent read, one link-target read, COMMIT; before
    // that 3 + N: 20 at 17 intents).
    expect(
      await counted.count(async () => {
        listed = await intents(counted.execSql).listPendingMoveIntents();
      }),
    ).toBe(1);
    expect(listed).toHaveLength(17);
    // In the order of the plain intent read.
    expect(listed.map((intent) => intent.id)).toEqual(
      (
        await execSql(
          `SELECT id FROM local_intents
           WHERE lane = ? AND sync_status IN ('pending', 'blocked')
           ORDER BY created_at ASC`,
          [LOCAL_INTENT_LANES.documentPlacement],
        )
      ).map((row) => String(Reflect.get(row, "id"))),
    );
    expect(listed[0]).toMatchObject({
      additionalLinkContainerIds: ["two"],
      removedLinkContainerIds: ["one"],
    });
    expect(listed[1]).toMatchObject({
      additionalLinkContainerIds: ["one", "two"],
    });
    expect(listed[1]?.removedLinkContainerIds).toBeUndefined();
  } finally {
    close();
  }
});

test("pending placement intents never read a half-written enqueue", async () => {
  const sqlite = await createTestExecSql("move-intent-read-lock");
  const reachedTargets = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  // Pauses an enqueue after it rewrote the intent and dropped its old link
  // targets, before it writes the new ones.
  const execSql = createExecSql({
    async exec({ sql, bind, rowMode }) {
      if (hold && /insert into "document_intent_link_targets"/i.test(sql)) {
        reachedTargets.resolve();
        await release.promise;
      }
      return {
        rows: await sqlite.execSql(
          sql,
          bind,
          rowMode ? { rowMode } : undefined,
        ),
      };
    },
  });
  const link = (targetContainerId: string) =>
    intents(execSql).enqueueLinkIntent({
      documentId: "remote",
      localId: "local",
      sourceContainerId: "source",
      targetContainerId,
    });
  try {
    await link("one");
    hold = true;
    const enqueue = link("two");
    await reachedTargets.promise;
    let listed: Awaited<
      ReturnType<DocumentMoveIntentRepository["listPendingMoveIntents"]>
    > | null = null;
    const read = intents(execSql)
      .listPendingMoveIntents()
      .then((records) => {
        listed = records;
      });
    // Long enough for a read that skipped the lock to answer.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(listed).toBeNull();
    release.resolve();
    await Promise.all([enqueue, read]);
    expect(listed).toMatchObject([
      { additionalLinkContainerIds: ["one", "two"] },
    ]);
  } finally {
    release.resolve();
    sqlite.close();
  }
});

test("a listing window reads its count only when the page cannot give it", async () => {
  const { close, execSql } = await createTestExecSql("listing-window-count");
  try {
    await containers.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    for (const index of [1, 2, 3])
      await saveTestDocument({
        containerId: "folder",
        documentId: `remote-${index}`,
        execSql,
        id: `note-${index}`,
        title: `Note ${index}`,
        updatedAt: `2026-05-0${index}T00:00:00.000Z`,
      });
    const counted = countingExecSql(execSql);
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql: counted.execSql },
    });
    const windows = {
      items: (containerId: string, limit: number, offset: number) =>
        queries.listContainerItemWindow({
          containerId,
          limit,
          offset,
          sort: { direction: "asc", key: "name" },
        }),
      sidebar: (containerId: string, limit: number, offset: number) =>
        queries.listContainerDocumentSidebarWindow({
          containerId,
          limit,
          offset,
        }),
    };
    // Both windows ensure their schema on the first call through a handle.
    await windows.items("folder", 1, 0);
    await windows.sidebar("folder", 1, 0);
    // [container, limit, offset, rows, total, statements]. A page that ends
    // short of its limit is the whole answer (was count + page: 2); a full
    // page, an empty page past the first row, and a limit of zero still
    // count.
    const cases: Array<[string, number, number, number, number, number]> = [
      ["folder", 10, 0, 3, 3, 1],
      ["folder", 2, 2, 1, 3, 1],
      ["empty", 10, 0, 0, 0, 1],
      ["folder", 3, 0, 3, 3, 2],
      ["folder", 2, 0, 2, 3, 2],
      ["folder", 2, 5, 0, 3, 2],
      ["folder", 0, 0, 0, 3, 1],
    ];
    for (const read of [windows.items, windows.sidebar])
      for (const [container, limit, offset, rows, total, statements] of cases) {
        let listed = { rows: [] as ReadonlyArray<unknown>, totalCount: -1 };
        const issued = await counted.count(async () => {
          listed = await read(container, limit, offset);
        });
        expect([container, limit, offset, issued]).toEqual([
          container,
          limit,
          offset,
          statements,
        ]);
        expect(listed.rows).toHaveLength(rows);
        expect(listed.totalCount).toBe(total);
      }
  } finally {
    close();
  }
});
