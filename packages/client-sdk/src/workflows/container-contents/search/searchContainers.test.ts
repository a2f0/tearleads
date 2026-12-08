import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { syncContainerSearchIndex } from "../../../data/persistence/container-contents/containerSearchIndexPersistence";
import type {
  ExecSql,
  SqlBind,
  SqlRowMode,
} from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  expectContainerRow,
  searchRowId,
} from "./searchDocuments.testFixtures";

describe("searchLocalDocuments container (folder) FTS5 search", () => {
  test("excludes the currently scoped folder while respecting recursive vs direct folder scope and Trash", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-containers-scope",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root",
        name: "Home",
        organizationId: "org-1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "work",
        name: "Work Plans",
        organizationId: "org-1",
        parentId: "root",
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "work-child",
        name: "Work Plans 2026",
        organizationId: "org-1",
        parentId: "work",
        timestamp: "2026-01-03T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "work-grandchild",
        name: "Work Plans Q4",
        organizationId: "org-1",
        parentId: "work-child",
        timestamp: "2026-01-04T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash",
        name: "Trash Plans",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "trash-slot",
        timestamp: "2026-01-05T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash-child",
        name: "Archived Plans",
        organizationId: "org-1",
        parentId: "trash",
        timestamp: "2026-01-06T00:00:00.000Z",
      });

      // Global search without Trash includes visible folders and skips Trash subtree.
      const globalNoTrash = await searchLocalDocuments({
        execSql,
        query: "Plans",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(globalNoTrash.rows.map(searchRowId).sort()).toEqual([
        "work",
        "work-child",
        "work-grandchild",
      ]);

      // Global search with Trash enabled includes Trash and its matching subfolders.
      const globalWithTrash = await searchLocalDocuments({
        execSql,
        query: "Plans",
        scope: {
          includeTrash: true,
          kind: "global",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(globalWithTrash.rows.map(searchRowId).sort()).toEqual([
        "trash",
        "trash-child",
        "work",
        "work-child",
        "work-grandchild",
      ]);

      // Recursive folder scope excludes the scoped folder itself ("work") and returns descendants.
      const recursive = await searchLocalDocuments({
        execSql,
        query: "Plans",
        scope: {
          containerId: "work",
          includeSubfolders: true,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(recursive.rows.map(searchRowId).sort()).toEqual([
        "work-child",
        "work-grandchild",
      ]);
      const childRow = expectContainerRow(
        recursive.rows.find((row) => searchRowId(row) === "work-child"),
      );
      expect(childRow.parentId).toBe("work");

      // Direct folder scope excludes the scoped folder itself and returns only direct child folders.
      const direct = await searchLocalDocuments({
        execSql,
        query: "Plans",
        scope: {
          containerId: "work",
          includeSubfolders: false,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(direct.rows.map(searchRowId)).toEqual(["work-child"]);

      // Direct search from root excludes Trash child folder.
      const rootDirect = await searchLocalDocuments({
        execSql,
        query: "Plans",
        scope: {
          containerId: "root",
          includeSubfolders: false,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(rootDirect.rows.map(searchRowId)).toEqual(["work"]);

      // Searching directly inside Trash excludes Trash itself and returns matching subfolders.
      const insideTrash = await searchLocalDocuments({
        execSql,
        query: "Plans",
        scope: {
          containerId: "trash",
          includeSubfolders: true,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(insideTrash.rows.map(searchRowId)).toEqual(["trash-child"]);

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });

  test("stays in sync across renames, deletions, mixed short-term Unicode queries, custom icons, and VACUUM", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-containers-lifecycle",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: "phosphor:briefcase",
          id: "folder-tax",
          metadataDocumentId: "meta-tax",
          name: "Été Tax_2026",
          organizationId: "org-1",
          parentId: null,
          serverCreatedAt: "2026-01-01T00:00:00.000Z",
          serverUpdatedAt: "2026-01-01T00:00:00.000Z",
          systemSlot: null,
        },
        null,
        { localUpdatedAt: "2026-01-01T00:00:00.000Z" },
      );
      await saveTestContainer({
        execSql,
        id: "folder-drop",
        name: "Temporary Folder",
        organizationId: "org-1",
        parentId: "folder-tax",
        timestamp: "2026-01-02T00:00:00.000Z",
      });

      // Concurrent initial searches reconcile the container index cleanly without FTS corruption.
      const [initialA, initialB] = await Promise.all([
        searchLocalDocuments({
          execSql,
          query: "e 2026",
          scope: { kind: "global" },
        }),
        searchLocalDocuments({
          execSql,
          query: "Tax_2026",
          scope: { kind: "global" },
        }),
      ]);
      const matchedTax = expectContainerRow(initialA.rows[0]);
      expect(matchedTax.id).toBe("folder-tax");
      expect(matchedTax.icon).toBe("phosphor:briefcase");
      expect(matchedTax.syncState.status).toBe("synced");
      expect(initialB.rows.map(searchRowId)).toEqual(["folder-tax"]);
      const shortTermContainerOnly = await searchLocalDocuments({
        execSql,
        itemKinds: ["container"],
        query: "e 2026",
        scope: { kind: "global" },
        sort: { direction: "asc", key: "name" },
      });
      expect(shortTermContainerOnly.rows.map(searchRowId)).toEqual([
        "folder-tax",
      ]);

      // Renaming removes the old name and indexes the new name.
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: "phosphor:briefcase",
          id: "folder-tax",
          metadataDocumentId: "meta-tax",
          name: "Winter Archive 2027",
          organizationId: "org-1",
          parentId: null,
          serverCreatedAt: "2026-01-01T00:00:00.000Z",
          serverUpdatedAt: "2026-01-03T00:00:00.000Z",
          systemSlot: null,
        },
        null,
        { localUpdatedAt: "2026-01-03T00:00:00.000Z" },
      );
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "Tax_2026",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "2027",
            scope: { kind: "global" },
          })
        ).rows.map(searchRowId),
      ).toEqual(["folder-tax"]);

      // Deleting a container prunes its index row and survives VACUUM intact.
      await execSql("DELETE FROM containers WHERE id = ?", ["folder-drop"]);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "Temporary",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);
      await execSql("VACUUM");
      await assertFtsIntegrity(execSql);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "Archive",
            scope: { kind: "global" },
          })
        ).rows.map(searchRowId),
      ).toEqual(["folder-tax"]);
    } finally {
      close();
    }
  });

  test("excludes hidden system containers, unhydrated container shells, and respects itemKinds filtering", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-containers-visibility",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root",
        name: "Home",
        organizationId: "org-1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "hidden-slot",
        name: "SecretSystemFolder",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "roster-profiles-slot",
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "unhydrated-folder",
        name: "UnhydratedFolderName",
        organizationId: "org-1",
        parentId: "root",
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      // Mark unhydrated-folder's metadata document as an unhydrated discovery shell.
      await execSql(
        `INSERT INTO documents (
           app_kind, local_id, document_id, snapshot_end_version, access_epoch, updated_at
         ) VALUES ('container-metadata', ?, 'remote-meta-1', '', 1, ?)`,
        ["unhydrated-folder", "2026-01-02T00:00:00.000Z"],
      );
      const note = await createNoteDoc({
        body: "Body text",
        title: "Home Note",
      });
      try {
        await createPersistedDocument({
          containerId: "root",
          doc: note,
          execSql,
          localId: "doc-home",
          title: "Home Note",
          updatedAt: "2026-01-03T00:00:00.000Z",
        });
      } finally {
        note.free();
      }

      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "SecretSystemFolder",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "UnhydratedFolderName",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);

      // Searching "Home" globally returns both the container and the note,
      // grouping folders ahead of documents within the same match tier.
      const mixed = await searchLocalDocuments({
        execSql,
        query: "Home",
        scope: { kind: "global" },
      });
      expect(mixed.rows.map(searchRowId)).toEqual(["root", "doc-home"]);

      // Explicit empty itemKinds returns nothing.
      const none = await searchLocalDocuments({
        execSql,
        itemKinds: [],
        query: "Home",
        scope: { kind: "global" },
      });
      expect(none).toEqual({
        rows: [],
        totalCount: 0,
        unhydratedDocumentCount: 0,
      });

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });

  test("syncContainerSearchIndex single-flights concurrent callers and honors fresh: true", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-containers-single-flight",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root",
        name: "Alpha",
        organizationId: "org-1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await syncContainerSearchIndex(execSql);

      let release = (): void => undefined;
      const opened = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = (): void => undefined;
      const diffRead = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let diffCalls = 0;
      let held = false;
      const gated = (async (
        sql: string,
        bind?: SqlBind,
        options?: { rowMode?: SqlRowMode },
      ) => {
        const rows = await execSql(sql, bind, options);
        if (sql.includes("'delete' AS op")) {
          diffCalls += 1;
          if (!held) {
            held = true;
            reached();
            await opened;
          }
        }
        return rows;
      }) as ExecSql;

      const earlier = syncContainerSearchIndex(gated);
      await diffRead;
      await saveTestContainer({
        execSql,
        id: "folder-beta",
        name: "BetaFolder",
        organizationId: "org-1",
        parentId: "root",
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      const joined = syncContainerSearchIndex(gated);
      const fresh = syncContainerSearchIndex(gated, { fresh: true });
      release();

      await Promise.all([earlier, joined, fresh]);
      // Run 1 (shared by earlier + joined) ran 1 diff read (no changes at t=0);
      // Run 2 (fresh) ran initial diff + live diff inside transaction (2 reads).
      expect(diffCalls).toBe(3);

      const results = await searchLocalDocuments({
        execSql,
        query: "BetaFolder",
        scope: { kind: "global" },
      });
      expect(results.rows.map(searchRowId)).toEqual(["folder-beta"]);
      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });
});
