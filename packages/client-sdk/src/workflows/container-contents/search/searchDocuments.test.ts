import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DocumentContainerProjectionRepository } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "./searchDocuments.testFixtures";

describe("searchLocalDocuments & hybrid FTS5 index", () => {
  test("ranks word matches ahead of trigram matches, supports mid-token substrings and short terms, and never returns folder names", async () => {
    const { close, execSql } = await createTestExecSql("search-hybrid-ranking");
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-alpha",
        name: "AlphaFolderUniqueName",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const docExact = await createNoteDoc({
        body: "Review quarterly budget numbers.",
        title: "Q4 Budget Plan",
      });
      const docSubstr = await createNoteDoc({
        body: "Vehicle VIN 1HGCM82633A984210 and file final_budget_2026.pdf",
        title: "Fleet Records",
      });
      const docEnv = await createNoteDoc({
        body: "STRIPE_WEBHOOK_SECRET rotated in prod",
        title: "Deploy Checklist",
      });
      try {
        await createPersistedDocument({
          containerId: "folder-alpha",
          doc: docExact,
          execSql,
          localId: "doc-exact",
          title: "Q4 Budget Plan",
          updatedAt: "2026-01-02T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-alpha",
          doc: docSubstr,
          execSql,
          localId: "doc-substr",
          title: "Fleet Records",
          updatedAt: "2026-01-03T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-alpha",
          doc: docEnv,
          execSql,
          localId: "doc-env",
          title: "Deploy Checklist",
          updatedAt: "2026-01-04T00:00:00.000Z",
        });
      } finally {
        docExact.free();
        docSubstr.free();
        docEnv.free();
      }

      // Folder names are never returned as search results.
      const folderNameResult = await searchLocalDocuments({
        execSql,
        query: "AlphaFolderUniqueName",
        scope: { kind: "global" },
      });
      expect(folderNameResult.rows).toEqual([]);
      expect(folderNameResult.totalCount).toBe(0);

      // Word/prefix match (tier 0) ranks ahead of mid-token trigram match (tier 1).
      const budgetResult = await searchLocalDocuments({
        execSql,
        query: "budget",
        scope: { kind: "global" },
      });
      expect(budgetResult.rows.map((row) => row.localId)).toEqual([
        "doc-exact",
        "doc-substr",
      ]);
      expect(budgetResult.rows[0]?.matchSource).toBe("word");

      // Mid-VIN substring match via trigram index.
      const vinResult = await searchLocalDocuments({
        execSql,
        query: "98421",
        scope: { kind: "global" },
      });
      expect(vinResult.rows.map((row) => row.localId)).toEqual(["doc-substr"]);
      expect(vinResult.rows[0]?.matchSource).toBe("trigram");
      expect(
        vinResult.rows[0]?.snippet?.segments.some(
          (segment) => segment.highlighted && segment.text === "98421",
        ),
      ).toBe(true);

      // Mid-underscore env key match via trigram index.
      const webhookResult = await searchLocalDocuments({
        execSql,
        query: "WEBHOOK",
        scope: { kind: "global" },
      });
      expect(webhookResult.rows.map((row) => row.localId)).toEqual(["doc-env"]);

      // Short 2-character query works via unicode61 word index.
      const shortResult = await searchLocalDocuments({
        execSql,
        query: "Q4",
        scope: { kind: "global" },
      });
      expect(shortResult.rows.map((row) => row.localId)).toEqual(["doc-exact"]);

      // Mixed short term + trigram substring query filters cleanly without bm25 error.
      const mixedShortTrigram = await searchLocalDocuments({
        execSql,
        query: "in 98421",
        scope: { kind: "global" },
      });
      expect(mixedShortTrigram.rows.map((row) => row.localId)).toEqual([
        "doc-substr",
      ]);

      // FTS5 operators in user input never throw syntax errors.
      const operatorResult = await searchLocalDocuments({
        execSql,
        query: 'AND OR NOT NEAR "unclosed quote',
        scope: { kind: "global" },
      });
      expect(operatorResult.totalCount).toBe(0);

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });

  test("scopes searches globally (with Trash toggle), recursively to a folder, or directly to one folder", async () => {
    const { close, execSql } = await createTestExecSql("search-scopes");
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
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "work-sub",
        name: "2026",
        organizationId: "org-1",
        parentId: "work",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash",
        name: "Trash",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "trash",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash-sub",
        name: "OldFolder",
        organizationId: "org-1",
        parentId: "trash",
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      for (const [localId, containerId, title] of [
        ["doc-home", "root", "Roadmap Home"],
        ["doc-work", "work", "Roadmap Work"],
        ["doc-sub", "work-sub", "Roadmap Subfolder"],
        ["doc-trash", "trash-sub", "Roadmap Deleted"],
      ] as const) {
        const doc = await createNoteDoc({ title });
        try {
          await createPersistedDocument({
            containerId,
            doc,
            execSql,
            localId,
            title,
            updatedAt: "2026-01-05T00:00:00.000Z",
          });
        } finally {
          doc.free();
        }
      }

      const globalNoTrash = await searchLocalDocuments({
        execSql,
        query: "Roadmap",
        scope: { kind: "global", trashContainerIds: ["trash"] },
      });
      expect(globalNoTrash.rows.map((r) => r.localId).sort()).toEqual([
        "doc-home",
        "doc-sub",
        "doc-work",
      ]);

      const globalWithTrash = await searchLocalDocuments({
        execSql,
        query: "Roadmap",
        scope: {
          includeTrash: true,
          kind: "global",
          trashContainerIds: ["trash"],
        },
      });
      expect(globalWithTrash.rows.map((r) => r.localId).sort()).toEqual([
        "doc-home",
        "doc-sub",
        "doc-trash",
        "doc-work",
      ]);

      const folderRecursive = await searchLocalDocuments({
        execSql,
        query: "Roadmap",
        scope: { containerId: "work", includeSubfolders: true, kind: "folder" },
      });
      expect(folderRecursive.rows.map((r) => r.localId).sort()).toEqual([
        "doc-sub",
        "doc-work",
      ]);

      const folderDirect = await searchLocalDocuments({
        execSql,
        query: "Roadmap",
        scope: {
          containerId: "work",
          includeSubfolders: false,
          kind: "folder",
        },
      });
      expect(folderDirect.rows.map((r) => r.localId)).toEqual(["doc-work"]);
    } finally {
      close();
    }
  });

  test("deduplicates multi-linked documents, hides tombstone holds, and counts unhydrated shells", async () => {
    const { close, execSql } = await createTestExecSql("search-visibility");
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-a",
        name: "A",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "folder-b",
        name: "B",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const doc = await createNoteDoc({
        body: "Shared specification document",
        title: "Shared Spec",
      });
      try {
        await createPersistedDocument({
          containerId: "folder-a",
          doc,
          documentId: "remote-doc-1",
          execSql,
          localId: "doc-linked",
          title: "Shared Spec",
          updatedAt: "2026-01-05T00:00:00.000Z",
        });
      } finally {
        doc.free();
      }

      const linkRepo = new DocumentContainerProjectionRepository(execSql);
      await linkRepo.ensureSchema();
      await linkRepo.replaceDocumentLinks("remote-doc-1", [
        "folder-a",
        "folder-b",
      ]);

      // Add an unhydrated remote shell (empty snapshot_end_version with non-null document_id).
      await sqlDocumentsPersistence.saveDocument(
        execSql,
        {
          accessEpoch: 1,
          containerId: "folder-a",
          documentId: "remote-shell-1",
          documentKind: "note",
          id: "doc-shell",
          snapshotEndVersion: "",
          text: "",
          title: "Unhydrated Shared Spec",
        },
        { updatedAt: "2026-01-06T00:00:00.000Z" },
      );

      // Deduplicated globally, linked count = 2, unhydratedDocumentCount = 1.
      const globalResult = await searchLocalDocuments({
        execSql,
        query: "Shared",
        scope: { kind: "global" },
      });
      expect(globalResult.totalCount).toBe(1);
      expect(globalResult.unhydratedDocumentCount).toBe(1);
      expect(globalResult.rows[0]?.localId).toBe("doc-linked");
      expect(globalResult.rows[0]?.containerId).toBe("folder-a");
      expect(globalResult.rows[0]?.linkedContainerCount).toBe(2);

      // Secondary folder search finds the linked doc with folder-b as containerId.
      const folderBResult = await searchLocalDocuments({
        execSql,
        query: "Shared",
        scope: { containerId: "folder-b", kind: "folder" },
      });
      expect(folderBResult.rows.map((r) => r.localId)).toEqual(["doc-linked"]);
      expect(folderBResult.rows[0]?.containerId).toBe("folder-b");

      // Tombstone hold hides placement in folder-b.
      await execSql(
        `INSERT INTO container_document_tombstone_holds (
           container_id, document_id, hidden, tombstoned_at, updated_at
         ) VALUES (?, ?, 1, ?, ?)`,
        [
          "folder-b",
          "remote-doc-1",
          "2026-01-07T00:00:00.000Z",
          "2026-01-07T00:00:00.000Z",
        ],
      );
      const afterHold = await searchLocalDocuments({
        execSql,
        query: "Shared",
        scope: { containerId: "folder-b", kind: "folder" },
      });
      expect(afterHold.rows).toEqual([]);
    } finally {
      close();
    }
  });

  test("excludes hidden built-in system containers and terminates safely on container parent cycles", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-system-slots-and-cycles",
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
        id: "contacts-folder",
        name: "Contacts",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "contacts-slot",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "roster-folder",
        name: "Roster Profiles",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "roster-profiles-slot",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "cycle-a",
        name: "Cycle A",
        organizationId: "org-1",
        parentId: "root",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "cycle-b",
        name: "Cycle B",
        organizationId: "org-1",
        parentId: "cycle-a",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      // Introduce a parent cycle directly in SQLite to verify UNION terminates.
      await execSql("UPDATE containers SET parent_id = ? WHERE id = ?", [
        "cycle-b",
        "cycle-a",
      ]);

      for (const [localId, containerId, title] of [
        ["doc-contact", "contacts-folder", "Alice Directory"],
        ["doc-roster", "roster-folder", "Alice Roster Profile"],
        ["doc-cycle", "cycle-b", "Alice Cycle Note"],
      ] as const) {
        const doc = await createNoteDoc({ title });
        try {
          await createPersistedDocument({
            containerId,
            doc,
            execSql,
            localId,
            title,
            updatedAt: "2026-01-05T00:00:00.000Z",
          });
        } finally {
          doc.free();
        }
      }

      // Global search hides Roster Profiles and includes visible Contacts slot.
      const globalResult = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: { kind: "global" },
        visibleSystemSlots: ["contacts-slot"],
      });
      expect(globalResult.rows.map((r) => r.localId)).toEqual(["doc-contact"]);

      // Recursive folder search from root also excludes hidden system slots.
      const rootResult = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: { containerId: "root", includeSubfolders: true, kind: "folder" },
        visibleSystemSlots: ["contacts-slot"],
      });
      expect(rootResult.rows.map((r) => r.localId)).toEqual(["doc-contact"]);

      // Folder search rooted inside a parent cycle terminates cleanly.
      const cycleResult = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: {
          containerId: "cycle-a",
          includeSubfolders: true,
          kind: "folder",
        },
      });
      expect(cycleResult.rows.map((r) => r.localId)).toEqual(["doc-cycle"]);
    } finally {
      close();
    }
  });
});
