import { describe, expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "../../../data/documents/documentKinds";
import { DOCUMENT_SEARCH_INDEX_VERSION } from "../../../data/documents/documentSearchProjection";
import { localSchemaMigrations } from "../../../data/sqlite/migrations/localSchemaMigrations";
import { migrateLocalSchema } from "../../../data/sqlite/migrations/migrateLocalSchema";
import { backfillDocumentSearchIndex } from "../../documents/search/documentSearchBackfill";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  expectDocumentRow,
  searchRowId,
} from "./searchDocuments.testFixtures";

describe("searchLocalDocuments type_text matching", () => {
  test("matches document and folder type strings, supports combined type+content queries, ranks title hits first, and avoids trigram false positives", async () => {
    const { close, execSql } = await createTestExecSql("search-type-text");
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-finance",
        name: "Finance",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "folder-personal",
        name: "Personal",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const readField = (
        fields: Readonly<Record<string, unknown>>,
        key: string,
        fallback = "",
      ): string => String(fields[key] ?? fallback);
      const projectors = createDocumentProjectorRegistry([
        {
          kind: "note",
          label: "note",
          searchAliases: ["notes"],
        },
        {
          kind: "todo_list",
          label: "to-do list",
          project: ({ structuredFields }) => ({
            fieldValidationIssues: [],
            structuredFields: {
              description: readField(structuredFields, "description"),
              listName: readField(structuredFields, "listName"),
            },
            title: readField(
              structuredFields,
              "listName",
              "Untitled to-do list",
            ),
          }),
          searchAliases: ["todo list", "todos", "lists"],
        },
        {
          kind: "credit_card",
          label: "credit card",
          project: ({ structuredFields }) => ({
            fieldValidationIssues: [],
            structuredFields: {
              issuer: readField(structuredFields, "issuer"),
            },
            title: readField(
              structuredFields,
              "issuer",
              "Untitled credit card",
            ),
          }),
          searchAliases: ["cards"],
        },
      ]);

      const todoErrands = await createDocument("search-type-peer");
      const todoTravel = await createDocument("search-type-peer");
      const creditCard = await createDocument("search-type-peer");
      const noteTitledTodo = await createNoteDoc({
        body: "Review quarterly goals",
        title: "Todo Overview",
      });
      const noteGroceries = await createNoteDoc({
        body: "Pick up groceries on Friday",
        title: "Friday Reminder",
      });
      try {
        initializeStoredDocumentKind(todoErrands, "todo_list", projectors);
        writeStoredDocumentFields(
          todoErrands,
          "todo_list",
          {
            description: "Buy groceries and milk",
            listName: "Weekend Errands",
          },
          projectors,
        );
        todoErrands.commit();

        initializeStoredDocumentKind(todoTravel, "todo_list", projectors);
        writeStoredDocumentFields(
          todoTravel,
          "todo_list",
          { description: "Pack charger", listName: "Packing" },
          projectors,
        );
        todoTravel.commit();

        initializeStoredDocumentKind(creditCard, "credit_card", projectors);
        writeStoredDocumentFields(
          creditCard,
          "credit_card",
          { issuer: "Sapphire Visa" },
          projectors,
        );
        creditCard.commit();

        await createPersistedDocument({
          containerId: "folder-personal",
          doc: todoErrands,
          documentKind: "todo_list",
          execSql,
          localId: "doc-todo-errands",
          projectSearch: false,
          title: "Weekend Errands",
          updatedAt: "2026-01-02T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-personal",
          doc: todoTravel,
          documentKind: "todo_list",
          execSql,
          localId: "doc-todo-travel",
          projectSearch: false,
          title: "Packing",
          updatedAt: "2026-01-03T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-finance",
          doc: creditCard,
          documentKind: "credit_card",
          execSql,
          localId: "doc-card",
          projectSearch: false,
          title: "Sapphire Visa",
          updatedAt: "2026-01-04T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-personal",
          doc: noteTitledTodo,
          documentKind: "note",
          execSql,
          localId: "doc-note-todo-title",
          projectSearch: false,
          title: "Todo Overview",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-personal",
          doc: noteGroceries,
          documentKind: "note",
          execSql,
          localId: "doc-note-groceries",
          projectSearch: false,
          title: "Friday Reminder",
          updatedAt: "2026-01-05T00:00:00.000Z",
        });

        await backfillDocumentSearchIndex(execSql, {
          documentProjectors: projectors,
        });
      } finally {
        todoErrands.free();
        todoTravel.free();
        creditCard.free();
        noteTitledTodo.free();
        noteGroceries.free();
      }

      // Typing "todo" matches both to-do lists AND the note titled "Todo Overview",
      // with the title hit ranked ahead of type-only matches, and type_text never
      // leaks into content snippets.
      const todoResult = await searchLocalDocuments({
        execSql,
        query: "todo",
        scope: { kind: "global" },
      });
      expect(todoResult.rows.map(searchRowId)).toEqual([
        "doc-note-todo-title",
        "doc-todo-travel",
        "doc-todo-errands",
      ]);
      const typeOnlySnippet = expectDocumentRow(todoResult.rows[1]).snippet;
      const snippetText =
        typeOnlySnippet?.segments.map((segment) => segment.text).join("") ?? "";
      expect(snippetText).not.toMatch(/to-?do/iu);
      expect(
        typeOnlySnippet?.segments.every((segment) => !segment.highlighted) ??
          true,
      ).toBe(true);

      // Plural "todos" and hyphenated "to-do" match only the to-do lists.
      const todosResult = await searchLocalDocuments({
        execSql,
        query: "todos",
        scope: { kind: "global" },
      });
      expect(todosResult.rows.map(searchRowId)).toEqual([
        "doc-todo-travel",
        "doc-todo-errands",
      ]);
      const hyphenatedResult = await searchLocalDocuments({
        execSql,
        query: "to-do",
        scope: { kind: "global" },
      });
      expect(hyphenatedResult.rows.map(searchRowId)).toEqual([
        "doc-todo-travel",
        "doc-todo-errands",
      ]);

      // Combined type + content query narrows to the to-do list mentioning groceries,
      // excluding the plain note that mentions groceries without "todo".
      const combinedResult = await searchLocalDocuments({
        execSql,
        query: "todo groceries",
        scope: { kind: "global" },
      });
      expect(combinedResult.rows.map(searchRowId)).toEqual([
        "doc-todo-errands",
      ]);

      // Multi-word type + content query works for credit card.
      const cardResult = await searchLocalDocuments({
        execSql,
        query: "credit card visa",
        scope: { kind: "global" },
      });
      expect(cardResult.rows.map(searchRowId)).toEqual(["doc-card"]);

      // Typing "folder" matches visible folders, and "folder finance" narrows by name.
      const folderResult = await searchLocalDocuments({
        execSql,
        query: "folder",
        scope: { kind: "global" },
      });
      expect(folderResult.rows.map(searchRowId)).toEqual([
        "folder-finance",
        "folder-personal",
      ]);
      const folderFinance = await searchLocalDocuments({
        execSql,
        query: "folder finance",
        scope: { kind: "global" },
      });
      expect(folderFinance.rows.map(searchRowId)).toEqual(["folder-finance"]);

      // Mid-word trigrams inside type strings ("odo" in todo, "red" in credit, "old" in folder)
      // must not match `type_text` ("odo" only matches the note titled "Todo Overview").
      const odoResult = await searchLocalDocuments({
        execSql,
        query: "odo",
        scope: { kind: "global" },
      });
      expect(odoResult.rows.map(searchRowId)).toEqual(["doc-note-todo-title"]);
      for (const substringQuery of ["red", "old"]) {
        const result = await searchLocalDocuments({
          execSql,
          query: substringQuery,
          scope: { kind: "global" },
        });
        expect(result.rows).toEqual([]);
      }

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });

  test("backfill reindexes v1 rows after step 26 migration so type queries match existing documents and folders", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-type-text-backfill-upgrade",
    );
    try {
      await migrateLocalSchema(execSql, {
        migrations: localSchemaMigrations.slice(0, 24),
      });
      await execSql(`CREATE TABLE "document_search_content" (
        "search_rowid" INTEGER PRIMARY KEY,
        "local_id" TEXT NOT NULL UNIQUE,
        "title" TEXT NOT NULL DEFAULT '',
        "structured_text" TEXT NOT NULL DEFAULT '',
        "attachment_text" TEXT NOT NULL DEFAULT '',
        "body_text" TEXT NOT NULL DEFAULT '',
        "index_version" INTEGER NOT NULL DEFAULT 1,
        "snapshot_end_version" TEXT NOT NULL DEFAULT ''
      )`);
      await execSql(`CREATE VIRTUAL TABLE "document_search_fts_word" USING fts5(
        title, structured_text, attachment_text, body_text,
        content='document_search_content',
        content_rowid='search_rowid',
        tokenize='unicode61 remove_diacritics 2'
      )`);
      await execSql(`CREATE TABLE "container_search_content" (
        "search_rowid" INTEGER PRIMARY KEY,
        "container_id" TEXT NOT NULL UNIQUE,
        "source_name" TEXT NOT NULL DEFAULT '',
        "name" TEXT NOT NULL DEFAULT ''
      )`);
      await execSql(
        `INSERT INTO "document_search_content" (local_id, title, index_version, snapshot_end_version)
         VALUES ('legacy-todo', 'Weekend Errands', 1, 'vv-legacy')`,
      );
      await execSql(
        `INSERT INTO "container_search_content" (container_id, source_name, name)
         VALUES ('folder-1', 'Work', 'Work')`,
      );

      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-1",
        name: "Work",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const doc = await createDocument("search-type-upgrade-peer");
      try {
        initializeStoredDocumentKind(doc, "todo_list");
        writeStoredDocumentFields(doc, "todo_list", {
          listName: "Weekend Errands",
        });
        doc.commit();
        await createPersistedDocument({
          containerId: "folder-1",
          doc,
          documentKind: "todo_list",
          execSql,
          localId: "legacy-todo",
          projectSearch: false,
          title: "Weekend Errands",
          updatedAt: "2026-01-02T00:00:00.000Z",
        });
      } finally {
        doc.free();
      }

      const status = await backfillDocumentSearchIndex(execSql);
      expect(status.indexedThisRun).toBe(1);
      expect(
        await execSql(
          `SELECT index_version, type_text FROM "document_search_content" WHERE local_id = 'legacy-todo'`,
        ),
      ).toEqual([
        {
          index_version: DOCUMENT_SEARCH_INDEX_VERSION,
          type_text: "todo list",
        },
      ]);

      const todoHit = await searchLocalDocuments({
        execSql,
        query: "todo",
        scope: { kind: "global" },
      });
      expect(todoHit.rows.map(searchRowId)).toEqual(["legacy-todo"]);

      const folderHit = await searchLocalDocuments({
        execSql,
        query: "folder",
        scope: { kind: "global" },
      });
      expect(folderHit.rows.map(searchRowId)).toEqual(["folder-1"]);

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });
});
