import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { ensureDocumentCalendarSchema } from "../../persistence/documents/internal/documentCalendarIndexPersistence";
import {
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
  documentCalendarTables,
} from "../schema/documentCalendarSchema";
import {
  type ExecSql,
  ensureSqlTables,
  resetConnectionSchemaMemo,
} from "../sqlSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const VERSION_19_CALENDAR_ITEMS_DDL = `CREATE TABLE "document_calendar_items" (
  "local_id" TEXT NOT NULL,
  "item_key" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "all_day" INTEGER NOT NULL DEFAULT 1,
  "start_date" TEXT NOT NULL,
  "start_time" TEXT,
  "end_date" TEXT NOT NULL,
  "end_time" TEXT,
  "time_zone" TEXT,
  "location" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "repeat" TEXT NOT NULL DEFAULT '',
  "repeat_interval" INTEGER NOT NULL DEFAULT 1,
  "repeat_until" TEXT,
  "exdates" TEXT NOT NULL DEFAULT '',
  "row_id" TEXT,
  PRIMARY KEY ("local_id", "item_key")
)`;

async function assertCalendarFtsIntegrity(execSql: ExecSql): Promise<void> {
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}") VALUES('integrity-check')`,
  );
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}") VALUES('integrity-check')`,
  );
}

test("step 20 upgrades document_calendar_items with calendar_item_rowid, preserves rows/indexes, and rebuilds FTS5", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-calendar-item-rowid",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.slice(0, 18),
    });
    await execSql(VERSION_19_CALENDAR_ITEMS_DDL);
    await execSql(
      `INSERT INTO "document_calendar_items"
         (local_id, item_key, category, title, all_day, start_date, start_time,
          end_date, end_time, time_zone, location, notes, repeat,
          repeat_interval, repeat_until, exdates, row_id)
       VALUES
         ('cal-1', 'event:r1', 'event', 'Saturday Run', 0, '2026-07-04', '07:30',
          '2026-07-04', '08:30', 'America/New_York', 'Riverside Park', 'Bring electrolytes',
          'weekly', 1, NULL, '', 'r1'),
         ('cal-1', 'event:r2', 'event', 'Dentist Checkup', 0, '2026-08-15', '10:00',
          '2026-08-15', '11:00', NULL, 'Downtown Clinic', 'Serial ZX994411',
          '', 1, NULL, '', 'r2')`,
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");

    const columns = (
      await execSql(
        "SELECT name FROM pragma_table_info('document_calendar_items') ORDER BY cid",
      )
    ).map(({ name }) => String(name));
    expect(columns[0]).toBe("calendar_item_rowid");
    expect(columns).toContain("row_id");

    const rows = await execSql(
      `SELECT calendar_item_rowid, local_id, item_key, title, location, notes
         FROM "document_calendar_items"
        ORDER BY item_key ASC`,
    );
    expect(rows).toHaveLength(2);
    const { calendar_item_rowid: firstRowId, title: firstTitle } =
      rows[0] ?? {};
    const { title: secondTitle } = rows[1] ?? {};
    expect(Number(firstRowId)).toBeGreaterThan(0);
    expect(firstTitle).toBe("Saturday Run");
    expect(secondTitle).toBe("Dentist Checkup");

    // Unique (local_id, item_key) constraint is enforced.
    await expect(
      execSql(
        `INSERT INTO "document_calendar_items"
           (local_id, item_key, category, title, start_date, end_date)
         VALUES ('cal-1', 'event:r1', 'event', 'Duplicate', '2026-07-04', '2026-07-04')`,
      ),
    ).rejects.toThrow();

    // Secondary indexes were recreated.
    const indexNames = (
      await execSql(
        `SELECT name FROM sqlite_master
          WHERE type = 'index' AND tbl_name = 'document_calendar_items' AND sql IS NOT NULL
          ORDER BY name ASC`,
      )
    ).map(({ name }) => String(name));
    expect(indexNames).toEqual([
      "document_calendar_items_category_dates_idx",
      "document_calendar_items_repeat_dates_idx",
    ]);

    // Ensure schema validates requiredColumns and builds/rebuilds FTS5 tables.
    await ensureDocumentCalendarSchema(execSql);
    await assertCalendarFtsIntegrity(execSql);

    const wordHits = await execSql(
      `SELECT rowid FROM "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"
        WHERE "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}" MATCH '"Riverside"*'`,
    );
    expect(wordHits).toHaveLength(1);

    const trigramHits = await execSql(
      `SELECT rowid FROM "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"
        WHERE "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}" MATCH '"994411"'`,
    );
    expect(trigramHits).toHaveLength(1);

    // Simulate a local backup restore where FTS5 virtual tables are dropped
    // while regular rows remain, then ensureDocumentCalendarSchema rebuilds them.
    await execSql(`DROP TABLE "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"`);
    await execSql(`DROP TABLE "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"`);
    resetConnectionSchemaMemo(execSql);
    await ensureDocumentCalendarSchema(execSql);
    await assertCalendarFtsIntegrity(execSql);

    const rebuiltHits = await execSql(
      `SELECT rowid FROM "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"
        WHERE "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}" MATCH '"electrolytes"*'`,
    );
    expect(rebuiltHits).toHaveLength(1);

    // SQLite VACUUM preserves calendar_item_rowid and FTS5 integrity.
    await execSql(
      `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}", rowid, title, location, notes)
       SELECT 'delete', calendar_item_rowid, title, location, notes FROM "document_calendar_items" WHERE item_key = 'event:r1'`,
    );
    await execSql(
      `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}", rowid, title, location, notes)
       SELECT 'delete', calendar_item_rowid, title, location, notes FROM "document_calendar_items" WHERE item_key = 'event:r1'`,
    );
    await execSql(
      `DELETE FROM "document_calendar_items" WHERE item_key = 'event:r1'`,
    );
    await execSql("VACUUM");
    await assertCalendarFtsIntegrity(execSql);

    const afterVacuum = await execSql(
      `SELECT rowid FROM "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"
        WHERE "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}" MATCH '"994411"'`,
    );
    expect(afterVacuum).toHaveLength(1);
  } finally {
    close();
  }
});

test("step 20 skips a database that never created document_calendar_items", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-calendar-item-rowid-absent",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.slice(0, 18),
    });
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, documentCalendarTables);
    await ensureDocumentCalendarSchema(execSql);
    await assertCalendarFtsIntegrity(execSql);
  } finally {
    close();
  }
});
