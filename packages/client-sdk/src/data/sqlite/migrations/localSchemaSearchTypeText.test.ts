import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { ensureContainerTables } from "../../persistence/container-contents/containerPersistence";
import { syncContainerSearchIndex } from "../../persistence/container-contents/containerSearchIndexPersistence";
import {
  ensureDocumentSearchSchema,
  readDocumentSearchIndexEntryState,
  writeDocumentSearchIndexEntryInTransaction,
} from "../../persistence/documents/internal/documentSearchIndexPersistence";
import {
  CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  CONTAINER_SEARCH_FTS_WORD_TABLE,
  containerSearchTables,
} from "../schema/containerSearchSchema";
import {
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
  documentSearchTables,
} from "../schema/documentSearchSchema";
import { ensureSqlTables } from "../sqlSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

test("step 26 adds type_text and rebuilds pre-existing word FTS5 tables in place", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-search-type-text",
  );
  try {
    // Bootstrap ledger at v25 (versions 2..=25 = first 24 entries).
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
    await execSql(`CREATE VIRTUAL TABLE "container_search_fts_word" USING fts5(
      name,
      content='container_search_content',
      content_rowid='search_rowid',
      tokenize='unicode61 remove_diacritics 2'
    )`);

    await execSql(
      `INSERT INTO "document_search_content" (local_id, title, index_version, snapshot_end_version)
       VALUES ('legacy-todo', 'Weekend Errands', 1, 'vv-legacy')`,
    );
    await execSql(
      `INSERT INTO "container_search_content" (container_id, source_name, name)
       VALUES ('folder-1', 'Work', 'Work')`,
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");

    // Pre-existing word FTS5 tables are recreated with type_text and rebuilt
    // immediately so existing rows remain searchable before any backfill rewrite.
    const existingDocMatches = await execSql(
      `SELECT c.local_id
         FROM "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" f
         JOIN document_search_content c ON c.search_rowid = f.rowid
        WHERE "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" MATCH '"weekend"*'`,
    );
    expect(existingDocMatches).toEqual([{ local_id: "legacy-todo" }]);
    const existingContainerMatches = await execSql(
      `SELECT c.container_id
         FROM "${CONTAINER_SEARCH_FTS_WORD_TABLE}" f
         JOIN container_search_content c ON c.search_rowid = f.rowid
        WHERE "${CONTAINER_SEARCH_FTS_WORD_TABLE}" MATCH '"work"*'`,
    );
    expect(existingContainerMatches).toEqual([{ container_id: "folder-1" }]);

    await ensureDocumentSearchSchema(execSql);
    await ensureContainerTables(execSql);
    await execSql(
      `INSERT INTO containers (id, organization_id, display_name, local_created_at, local_updated_at)
       VALUES ('folder-1', 'org-1', 'Work', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    await syncContainerSearchIndex(execSql, { fresh: true });
    await writeDocumentSearchIndexEntryInTransaction({
      execSql,
      indexVersion: 2,
      localId: "legacy-todo",
      projection: {
        attachmentText: "",
        bodyText: "",
        structuredText: "Weekend Errands",
        title: "Weekend Errands",
        typeText: "to-do list todo list todos lists",
      },
      snapshotEndVersion: "vv-legacy",
      state: await readDocumentSearchIndexEntryState({
        execSql,
        liveVersionBind: [],
        liveVersionSql: "SELECT NULL",
        localId: "legacy-todo",
      }),
    });

    const docMatches = await execSql(
      `SELECT c.local_id
         FROM "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" f
         JOIN document_search_content c ON c.search_rowid = f.rowid
        WHERE "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" MATCH '"todo"*'`,
    );
    expect(docMatches).toEqual([{ local_id: "legacy-todo" }]);

    const containerMatches = await execSql(
      `SELECT c.container_id
         FROM "${CONTAINER_SEARCH_FTS_WORD_TABLE}" f
         JOIN container_search_content c ON c.search_rowid = f.rowid
        WHERE "${CONTAINER_SEARCH_FTS_WORD_TABLE}" MATCH '"folder"*'`,
    );
    expect(containerMatches).toEqual([{ container_id: "folder-1" }]);

    for (const table of [
      DOCUMENT_SEARCH_FTS_WORD_TABLE,
      DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
      CONTAINER_SEARCH_FTS_WORD_TABLE,
      CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
    ]) {
      await execSql(
        `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
      );
    }
  } finally {
    close();
  }
});

test("step 26 leaves absent word FTS5 tables absent on backup-shaped v25 databases until schema ensure rebuilds them", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-search-type-text-backup-shape",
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
    await execSql(
      `INSERT INTO "document_search_content" (local_id, title, index_version, snapshot_end_version)
       VALUES ('backup-doc', 'Quarterly Plan', 1, 'vv-1')`,
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    const ftsAfterMigrate = await execSql(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'document_search_fts_word'`,
    );
    expect(ftsAfterMigrate).toEqual([]);

    await ensureDocumentSearchSchema(execSql);
    const hits = await execSql(
      `SELECT c.local_id
         FROM "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" f
         JOIN document_search_content c ON c.search_rowid = f.rowid
        WHERE "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" MATCH '"quarterly"*'`,
    );
    expect(hits).toEqual([{ local_id: "backup-doc" }]);
  } finally {
    close();
  }
});

test("step 26 skips databases that have not created search content tables yet", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-search-type-text-absent",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.slice(0, 24),
    });
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, [
      ...documentSearchTables,
      ...containerSearchTables,
    ]);
  } finally {
    close();
  }
});
