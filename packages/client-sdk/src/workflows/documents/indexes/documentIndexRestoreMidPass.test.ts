import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { readRowString } from "../../../data/sqlite/rows/sqlRowReaders";
import {
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/documentCalendarSchema";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  readBackupDatabase,
  restoreBackupDatabase,
} from "../../backup/backupDatabase";
import { searchLocalCalendarItems } from "../../container-contents/calendar";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "../../container-contents/calendar/queryCalendar.testFixtures";
import { searchLocalDocuments } from "../../container-contents/search";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  holdAfterCandidateListing,
  searchRowId,
} from "../../container-contents/search/searchDocuments.testFixtures";
import { backfillDocumentCalendarIndex } from "../calendar/documentCalendarBackfill";
import { backfillDocumentSearchIndex } from "../search/documentSearchBackfill";
import {
  INDEX_TEST_UPDATED_AT,
  saveIndexTestRoot,
} from "./documentIndex.testFixtures";

/**
 * Restores the database from a backup of itself: every table is rebuilt and
 * the FTS5 tables, which a backup never carries, are gone until the next
 * schema ensure rebuilds them.
 */
async function restoreOwnBackup(execSql: ExecSql): Promise<void> {
  const backup = await readBackupDatabase({ execSql });
  await restoreBackupDatabase({
    execSql,
    indexes: backup.indexes,
    tables: backup.tables,
  });
}

async function listTables(execSql: ExecSql, names: ReadonlyArray<string>) {
  const rows = await execSql(
    `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  );
  return rows
    .map((row) => readRowString(row, "name"))
    .filter((name) => names.includes(name));
}

test("a restore that drops the FTS5 tables mid-pass leaves a whole search entry the next ensure indexes", async () => {
  const { close, execSql } = await createTestExecSql("index-restore-search");
  const doc = await createNoteDoc({
    body: "Quarterly figures",
    title: "note-a",
  });
  try {
    await saveIndexTestRoot(execSql);
    await createPersistedDocument({
      containerId: "root-1",
      doc,
      execSql,
      localId: "note-a",
      projectSearch: false,
      title: "note-a",
      updatedAt: INDEX_TEST_UPDATED_AT,
    });
    const { gated, listed, release } = holdAfterCandidateListing(execSql);

    // The pass has ensured its schema and listed note-a when the restore lands.
    const pass = backfillDocumentSearchIndex(gated);
    await listed;
    await restoreOwnBackup(execSql);
    expect(
      await listTables(execSql, [
        "document_search_fts_word",
        "document_search_fts_trigram",
      ]),
    ).toEqual([]);
    release();

    // The write sees no FTS5 table under its own transaction, so it commits
    // the content row alone instead of failing halfway.
    expect(await pass).toEqual({
      aborted: false,
      indexedCount: 1,
      indexedThisRun: 1,
      totalCount: 1,
    });
    expect(
      await execSql(`SELECT local_id, title FROM document_search_content`),
    ).toEqual([{ local_id: "note-a", title: "note-a" }]);

    // The next search ensures the schema again and rebuilds both FTS5 tables
    // from that row.
    const word = await searchLocalDocuments({
      execSql,
      query: "Quarterly",
      scope: { kind: "global" },
    });
    expect(word.rows.map(searchRowId)).toEqual(["note-a"]);
    const substring = await searchLocalDocuments({
      execSql,
      query: "arterl",
      scope: { kind: "global" },
    });
    expect(substring.rows.map(searchRowId)).toEqual(["note-a"]);
    await assertFtsIntegrity(execSql);
  } finally {
    doc.free();
    close();
  }
});

test("a restore that drops the FTS5 tables mid-pass leaves whole calendar items the next ensure indexes", async () => {
  const { close, execSql } = await createTestExecSql("index-restore-calendar");
  const documentProjectors = createDocumentProjectorRegistry(
    CALENDAR_TEST_PROJECTORS,
  );
  const doc = await createCalendarTestDoc({
    calendarName: "cal-a",
    events: [
      {
        fields: { allDay: "true", startDate: "2026-08-12", title: "Launch" },
        id: "event-1",
      },
    ],
  });
  try {
    await saveIndexTestRoot(execSql);
    await createPersistedDocument({
      containerId: "root-1",
      doc,
      documentKind: "calendar",
      execSql,
      localId: "cal-a",
      projectSearch: false,
      title: "cal-a",
      updatedAt: INDEX_TEST_UPDATED_AT,
    });
    const { gated, listed, release } = holdAfterCandidateListing(execSql);

    const pass = backfillDocumentCalendarIndex(gated, { documentProjectors });
    await listed;
    await restoreOwnBackup(execSql);
    expect(
      await listTables(execSql, [
        DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
        DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
      ]),
    ).toEqual([]);
    release();

    expect(await pass).toEqual({
      aborted: false,
      indexedCount: 1,
      indexedThisRun: 1,
      totalCount: 1,
    });
    expect(
      await execSql(`SELECT local_id, title FROM document_calendar_items`),
    ).toEqual([{ local_id: "cal-a", title: "Launch" }]);

    const found = await searchLocalCalendarItems({
      execSql,
      query: "Launch",
      scope: { kind: "global" },
    });
    expect(found.items.map((item) => item.localId)).toEqual(["cal-a"]);
    for (const table of [
      DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
      DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
    ]) {
      await execSql(
        `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
      );
    }
  } finally {
    doc.free();
    close();
  }
});
