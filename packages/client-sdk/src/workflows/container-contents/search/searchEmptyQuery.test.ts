import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DocumentContainerProjectionRepository } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  expectDocumentRow,
  searchRowId,
} from "./searchDocuments.testFixtures";

describe("searchLocalDocuments allowEmptyQuery browse-all", () => {
  test("returns all visible hydrated items respecting global, Trash, folder, subfolder, type, sort, and pagination filters", async () => {
    const { close, execSql } = await createTestExecSql("search-empty-browse");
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
        name: "Work",
        organizationId: "org-1",
        parentId: "root",
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "work-sub",
        name: "2026",
        organizationId: "org-1",
        parentId: "work",
        timestamp: "2026-01-03T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash",
        name: "Trash",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "trash-slot",
        timestamp: "2026-01-04T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash-sub",
        name: "Old Archive",
        organizationId: "org-1",
        parentId: "trash",
        timestamp: "2026-01-05T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "hidden-system",
        name: "Roster Profiles",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "roster-profiles-slot",
        timestamp: "2026-01-06T00:00:00.000Z",
      });

      for (const spec of [
        {
          body: "Home overview body",
          containerId: "root",
          documentId: "remote-home",
          documentKind: "note",
          localId: "doc-home",
          projectSearch: true,
          title: "Alpha Note",
          updatedAt: "2026-01-10T00:00:00.000Z",
        },
        {
          body: "Subfolder contact details",
          containerId: "work-sub",
          documentKind: "contact",
          localId: "doc-sub-contact",
          projectSearch: true,
          title: "Gamma Contact",
          updatedAt: "2026-01-12T00:00:00.000Z",
        },
        {
          body: "Deleted note in trash",
          containerId: "trash-sub",
          documentKind: "note",
          localId: "doc-trash",
          projectSearch: true,
          title: "Delta Trashed",
          updatedAt: "2026-01-13T00:00:00.000Z",
        },
        {
          body: "Hidden system doc",
          containerId: "hidden-system",
          documentKind: "note",
          localId: "doc-hidden",
          projectSearch: true,
          title: "Epsilon Hidden",
          updatedAt: "2026-01-14T00:00:00.000Z",
        },
        {
          body: "Unindexed work note body",
          containerId: "work",
          documentKind: "note",
          localId: "doc-work-unindexed",
          projectSearch: false,
          title: "Beta Unindexed",
          updatedAt: "2026-01-11T00:00:00.000Z",
        },
      ] as const) {
        const doc = await createNoteDoc({ body: spec.body, title: spec.title });
        try {
          await createPersistedDocument({
            containerId: spec.containerId,
            doc,
            documentId: "documentId" in spec ? spec.documentId : null,
            documentKind: spec.documentKind,
            execSql,
            localId: spec.localId,
            projectSearch: spec.projectSearch,
            title: spec.title,
            updatedAt: spec.updatedAt,
          });
        } finally {
          doc.free();
        }
      }

      // Link doc-home into work as well so deduplication and linkedContainerCount are verified.
      const linkRepo = new DocumentContainerProjectionRepository(execSql);
      await linkRepo.ensureSchema();
      await linkRepo.replaceDocumentLinks("remote-home", ["root", "work"]);

      // Add an unhydrated remote shell to ensure it is excluded from rows and counted.
      await sqlDocumentsPersistence.saveDocument(
        execSql,
        {
          accessEpoch: 1,
          containerId: "root",
          documentId: "remote-shell",
          documentKind: "note",
          id: "doc-shell",
          snapshotEndVersion: "",
          text: "",
          title: "Unhydrated Shell",
        },
        { updatedAt: "2026-01-15T00:00:00.000Z" },
      );

      // Without allowEmptyQuery, blank query still short-circuits and reports unhydrated count.
      const defaultBlank = await searchLocalDocuments({
        execSql,
        query: "",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(defaultBlank).toEqual({
        rows: [],
        totalCount: 0,
        unhydratedDocumentCount: 1,
      });

      // Global browse-all without Trash excludes Trash, hidden system slots, and unhydrated shells,
      // while including hydrated documents even before FTS projection runs.
      const globalNoTrash = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        query: "   ",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(globalNoTrash.totalCount).toBe(6);
      expect(globalNoTrash.unhydratedDocumentCount).toBe(1);
      // Relevance sorts folders ahead of documents, newest first within each group.
      expect(globalNoTrash.rows.map(searchRowId)).toEqual([
        "work-sub",
        "work",
        "root",
        "doc-sub-contact",
        "doc-work-unindexed",
        "doc-home",
      ]);
      const homeDoc = expectDocumentRow(
        globalNoTrash.rows.find((row) => searchRowId(row) === "doc-home"),
      );
      expect(homeDoc.linkedContainerCount).toBe(2);
      expect(homeDoc.titleSegments).toEqual([
        { highlighted: false, text: "Alpha Note" },
      ]);
      expect(
        homeDoc.snippet?.segments.every((segment) => !segment.highlighted),
      ).toBe(true);
      const unindexedDoc = expectDocumentRow(
        globalNoTrash.rows.find(
          (row) => searchRowId(row) === "doc-work-unindexed",
        ),
      );
      expect(unindexedDoc.snippet).toBeNull();

      // Global browse-all with Trash enabled includes Trash, Trash subfolders, and trashed docs.
      const globalWithTrash = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        query: "",
        scope: {
          includeTrash: true,
          kind: "global",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(globalWithTrash.totalCount).toBe(9);
      expect(globalWithTrash.rows.map(searchRowId).sort()).toEqual([
        "doc-home",
        "doc-sub-contact",
        "doc-trash",
        "doc-work-unindexed",
        "root",
        "trash",
        "trash-sub",
        "work",
        "work-sub",
      ]);

      // Recursive folder scope excludes the scoped folder itself and includes descendants.
      const workRecursive = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        query: "",
        scope: {
          containerId: "work",
          includeSubfolders: true,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(workRecursive.rows.map(searchRowId).sort()).toEqual([
        "doc-home",
        "doc-sub-contact",
        "doc-work-unindexed",
        "work-sub",
      ]);

      // Direct folder scope returns only direct child folders and direct documents.
      const workDirect = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        query: "",
        scope: {
          containerId: "work",
          includeSubfolders: false,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(workDirect.rows.map(searchRowId).sort()).toEqual([
        "doc-home",
        "doc-work-unindexed",
        "work-sub",
      ]);

      // Directly browsing Trash returns trashed subfolder and trashed doc (excluding Trash itself).
      const directTrash = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        query: "",
        scope: {
          containerId: "trash",
          includeSubfolders: true,
          kind: "folder",
          trashContainerIds: ["trash"],
        },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(directTrash.rows.map(searchRowId).sort()).toEqual([
        "doc-trash",
        "trash-sub",
      ]);

      // Filters: documentKinds, itemKinds, sorting, and pagination.
      const contactsOnly = await searchLocalDocuments({
        allowEmptyQuery: true,
        documentKinds: ["contact"],
        execSql,
        query: "",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(contactsOnly.rows.map(searchRowId)).toEqual(["doc-sub-contact"]);

      const foldersOnly = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        itemKinds: ["container"],
        query: "",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        sort: { direction: "asc", key: "name" },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(foldersOnly.rows.map(searchRowId)).toEqual([
        "work-sub",
        "root",
        "work",
      ]);

      const page2 = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        limit: 2,
        offset: 2,
        query: "",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        sort: { direction: "asc", key: "name" },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(page2.totalCount).toBe(6);
      expect(page2.rows.map(searchRowId)).toEqual([
        "doc-work-unindexed",
        "doc-sub-contact",
      ]);

      // Punctuation-only non-blank query must NOT fall back to returning all results.
      const punctuation = await searchLocalDocuments({
        allowEmptyQuery: true,
        execSql,
        query: "!",
        scope: { kind: "global", trashContainerIds: ["trash"] },
        visibleSystemSlots: ["trash-slot"],
      });
      expect(punctuation).toEqual({
        rows: [],
        totalCount: 0,
        unhydratedDocumentCount: 1,
      });
    } finally {
      close();
    }
  });
});
