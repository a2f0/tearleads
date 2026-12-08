import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DocumentContainerProjectionRepository } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { backfillDocumentSearchIndex } from "../../documents/search/documentSearchBackfill";
import { BACKFILL_BATCH_SIZE } from "../../documents/search/documentSearchBackfillWorker";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  expectContainerRow,
  expectDocumentRow,
  searchRowId,
} from "./searchDocuments.testFixtures";

describe("searchLocalDocuments & hybrid FTS5 index", () => {
  test("ranks word matches ahead of trigram matches, supports mid-token substrings and short terms, and includes matching folder names", async () => {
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

      // Matching folder names are returned as container results in global search.
      const folderNameResult = await searchLocalDocuments({
        execSql,
        query: "AlphaFolderUniqueName",
        scope: { kind: "global" },
      });
      expect(folderNameResult.totalCount).toBe(1);
      expect(expectContainerRow(folderNameResult.rows[0]).id).toBe(
        "folder-alpha",
      );

      // Word/prefix match (tier 0) ranks ahead of mid-token trigram match (tier 1).
      const budgetResult = await searchLocalDocuments({
        execSql,
        query: "budget",
        scope: { kind: "global" },
      });
      expect(budgetResult.rows.map(searchRowId)).toEqual([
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
      expect(vinResult.rows.map(searchRowId)).toEqual(["doc-substr"]);
      const vinRow = expectDocumentRow(vinResult.rows[0]);
      expect(vinRow.matchSource).toBe("trigram");
      expect(
        vinRow.snippet?.segments.some(
          (segment) => segment.highlighted && segment.text === "98421",
        ),
      ).toBe(true);

      // Mid-underscore env key match via trigram index.
      const webhookResult = await searchLocalDocuments({
        execSql,
        query: "WEBHOOK",
        scope: { kind: "global" },
      });
      expect(webhookResult.rows.map(searchRowId)).toEqual(["doc-env"]);

      // Short 2-character query works via unicode61 word index.
      const shortResult = await searchLocalDocuments({
        execSql,
        query: "Q4",
        scope: { kind: "global" },
      });
      expect(shortResult.rows.map(searchRowId)).toEqual(["doc-exact"]);

      // Mixed short term + trigram substring query filters cleanly without bm25 error.
      const mixedShortTrigram = await searchLocalDocuments({
        execSql,
        query: "in 98421",
        scope: { kind: "global" },
      });
      expect(mixedShortTrigram.rows.map(searchRowId)).toEqual(["doc-substr"]);

      // FTS5 operators in user input never throw syntax errors.
      const operatorResult = await searchLocalDocuments({
        execSql,
        query: 'AND OR NOT NEAR "unclosed quote',
        scope: { kind: "global" },
      });
      expect(operatorResult.totalCount).toBe(0);

      // Mixing a word token with a punctuation-only >=3-char token preserves AND semantics.
      const mixedPunctuation = await searchLocalDocuments({
        execSql,
        query: "budget ---",
        scope: { kind: "global" },
      });
      expect(mixedPunctuation.rows).toEqual([]);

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
      expect(globalNoTrash.rows.map(searchRowId).sort()).toEqual([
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
      expect(globalWithTrash.rows.map(searchRowId).sort()).toEqual([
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
      expect(folderRecursive.rows.map(searchRowId).sort()).toEqual([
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
      expect(folderDirect.rows.map(searchRowId)).toEqual(["doc-work"]);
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
      const linkedRow = expectDocumentRow(globalResult.rows[0]);
      expect(linkedRow.localId).toBe("doc-linked");
      expect(linkedRow.containerId).toBe("folder-a");
      expect(linkedRow.linkedContainerCount).toBe(2);

      // Secondary folder search finds the linked doc with folder-b as containerId.
      const folderBResult = await searchLocalDocuments({
        execSql,
        query: "Shared",
        scope: { containerId: "folder-b", kind: "folder" },
      });
      expect(folderBResult.rows.map(searchRowId)).toEqual(["doc-linked"]);
      expect(expectDocumentRow(folderBResult.rows[0]).containerId).toBe(
        "folder-b",
      );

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

  test("serves partial matches cleanly while multi-batch backfill is concurrently indexing", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-concurrent-backfill",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-a",
        name: "Notes",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const docCount = BACKFILL_BATCH_SIZE + 4;
      for (let index = 0; index < docCount; index += 1) {
        const padded = String(index).padStart(2, "0");
        const doc = await createNoteDoc({
          body: `Concurrent quarterly ledger entry ${padded}`,
          title: `Ledger ${padded}`,
        });
        try {
          await createPersistedDocument({
            containerId: "folder-a",
            doc,
            execSql,
            localId: `doc-${padded}`,
            projectSearch: false,
            title: `Ledger ${padded}`,
            updatedAt: "2026-01-05T00:00:00.000Z",
          });
        } finally {
          doc.free();
        }
      }

      const midRunSearches: Promise<{
        readonly indexedCount: number;
        readonly rowCount: number;
        readonly totalCount: number;
      }>[] = [];

      const status = await backfillDocumentSearchIndex(execSql, {
        onProgress: ({ indexedCount, totalCount }) => {
          if (indexedCount > 0 && indexedCount < totalCount) {
            midRunSearches.push(
              searchLocalDocuments({
                execSql,
                limit: 50,
                query: "ledger",
                scope: { kind: "global" },
              }).then((result) => ({
                indexedCount,
                rowCount: result.rows.length,
                totalCount: result.totalCount,
              })),
            );
          }
        },
      });

      const observed = await Promise.all(midRunSearches);
      expect(status.indexedCount).toBe(docCount);
      expect(observed.length).toBeGreaterThanOrEqual(1);
      for (const sample of observed) {
        expect(sample.rowCount).toBeGreaterThanOrEqual(sample.indexedCount);
        expect(sample.totalCount).toBeGreaterThanOrEqual(sample.rowCount);
      }

      const finalResult = await searchLocalDocuments({
        execSql,
        limit: 50,
        query: "ledger",
        scope: { kind: "global" },
      });
      expect(finalResult.totalCount).toBe(docCount);
      expect(finalResult.rows.length).toBe(docCount);

      // Deterministic single-statement check: paginated search computes totalCount
      // and page rows in one matched_items SELECT, so concurrent indexing
      // cannot split COUNT and LIMIT/OFFSET across two snapshots.
      let matchedQueries = 0;
      const countingExecSql = ((sql, bind, options) => {
        if (sql.includes("matched_items")) {
          matchedQueries += 1;
        }
        return execSql(sql, bind, options);
      }) as typeof execSql;
      const page = await searchLocalDocuments({
        execSql: countingExecSql,
        limit: 5,
        offset: 5,
        query: "ledger",
        scope: { kind: "global" },
      });
      expect(matchedQueries).toBe(1);
      expect(page.totalCount).toBe(docCount);
      expect(page.rows.length).toBe(5);

      const pastEnd = await searchLocalDocuments({
        execSql,
        limit: 5,
        offset: docCount + 5,
        query: "ledger",
        scope: { kind: "global" },
      });
      expect(pastEnd.totalCount).toBe(docCount);
      expect(pastEnd.rows).toEqual([]);

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });
});
