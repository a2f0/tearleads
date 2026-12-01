import type { ExecSql } from "../sqlExec";

interface CalendarMigrationContext {
  hasTable(name: string): Promise<boolean>;
}

const CALENDAR_ITEMS_COLUMNS = `local_id, item_key, category, title, all_day, start_date, start_time,
  end_date, end_time, time_zone, location, notes, repeat, repeat_interval,
  repeat_until, exdates, row_id`;

/**
 * Step 20: add an explicit `calendar_item_rowid INTEGER PRIMARY KEY` column to
 * `document_calendar_items` (keeping `UNIQUE (local_id, item_key)` and
 * existing rows/indexes) so external-content FTS5 virtual tables can anchor to
 * a rowid that survives SQLite `VACUUM`.
 */
export async function migrateCalendarItemsRowId(
  execSql: ExecSql,
  context: CalendarMigrationContext,
): Promise<void> {
  if (!(await context.hasTable("document_calendar_items"))) {
    return;
  }
  const existingColumns = new Set(
    (
      await execSql(
        "SELECT name FROM pragma_table_info('document_calendar_items')",
      )
    )
      .map(({ name }) => name)
      .filter((name): name is string => typeof name === "string"),
  );
  if (existingColumns.has("calendar_item_rowid")) {
    return;
  }

  await execSql(`CREATE TABLE "document_calendar_items_with_rowid" (
    "calendar_item_rowid" INTEGER PRIMARY KEY,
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
    UNIQUE ("local_id", "item_key")
  )`);
  await execSql(
    `INSERT INTO "document_calendar_items_with_rowid" (${CALENDAR_ITEMS_COLUMNS})
     SELECT ${CALENDAR_ITEMS_COLUMNS}
       FROM "document_calendar_items"`,
  );
  await execSql('DROP TABLE "document_calendar_items"');
  await execSql(
    'ALTER TABLE "document_calendar_items_with_rowid" RENAME TO "document_calendar_items"',
  );
  await execSql(
    'CREATE INDEX IF NOT EXISTS "document_calendar_items_repeat_dates_idx" ON "document_calendar_items" ("repeat", "start_date", "end_date")',
  );
  await execSql(
    'CREATE INDEX IF NOT EXISTS "document_calendar_items_category_dates_idx" ON "document_calendar_items" ("category", "start_date")',
  );
}
