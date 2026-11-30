import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { integer, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { readTableColumns } from "../../../test/helpers/data/sqlitePragma";
import { ensureLocalSchemaMigrated } from "./migrations/migrateLocalSchema";
import { resetConnectionSchemaMemo } from "./sqlExec";
import type { SqlTableSchema } from "./sqlSchema";
import { defineSqlTableSchema, ensureSqlTables } from "./sqlTableSchema";

test("client sqlite schema renderer quotes identifiers and table unique constraints", async () => {
  const tableSchema: SqlTableSchema = defineSqlTableSchema(
    sqliteTable(
      "select",
      {
        enabled: integer("enabled", { mode: "boolean" })
          .notNull()
          .default(true),
        from: text("from").notNull(),
      },
      (table) => [unique().on(table.from, table.enabled)],
    ),
  );
  const { close, execSql } = await createTestExecSql(
    "app-schema-renderer-test",
  );

  try {
    expect(tableSchema.createSql).toContain(
      'CREATE TABLE IF NOT EXISTS "select"',
    );
    expect(tableSchema.createSql).toContain(
      '"enabled" INTEGER NOT NULL DEFAULT 1',
    );
    expect(tableSchema.createSql).toContain('"from" TEXT NOT NULL');
    expect(tableSchema.createSql).toContain('UNIQUE ("from", "enabled")');

    await ensureSqlTables(execSql, [tableSchema]);
    const { enabled, from } = await readTableColumns(execSql, "select");

    expect(enabled).toEqual({
      defaultValue: "1",
      notNull: 1,
      pk: 0,
      type: "INTEGER",
    });
    expect(from).toEqual({
      defaultValue: null,
      notNull: 1,
      pk: 0,
      type: "TEXT",
    });
  } finally {
    close();
  }
});

test("ensureSqlTables runs table migrate hooks before checking requiredColumns", async () => {
  const { close, execSql } = await createTestExecSql(
    "sql-table-schema-migrate-hook",
  );
  try {
    await execSql(
      'CREATE TABLE "host_projection" ("id" TEXT PRIMARY KEY NOT NULL, "old_name" TEXT NOT NULL DEFAULT \'\')',
    );
    await execSql(
      `INSERT INTO "host_projection" ("id", "old_name") VALUES ('row-1', 'val')`,
    );

    const tableSchema: SqlTableSchema = {
      ...defineSqlTableSchema(
        sqliteTable("host_projection", {
          id: text("id").primaryKey(),
          newName: text("new_name").notNull().default(""),
        }),
      ),
      requiredColumns: ["new_name"],
      migrate: async (txExecSql) => {
        const { new_name: newName, old_name: oldName } = await readTableColumns(
          txExecSql,
          "host_projection",
        );
        if (oldName && !newName) {
          await txExecSql(
            'ALTER TABLE "host_projection" RENAME COLUMN "old_name" TO "new_name"',
          );
        }
      },
    };

    await ensureSqlTables(execSql, [tableSchema]);
    expect(
      await execSql('SELECT "id", "new_name" FROM "host_projection"'),
    ).toEqual([{ id: "row-1", new_name: "val" }]);
  } finally {
    close();
  }
});

test("ensureSqlTables rolls back table migrate changes when requiredColumns fails", async () => {
  const { close, execSql } = await createTestExecSql(
    "sql-table-schema-migrate-rollback",
  );
  try {
    await execSql(
      'CREATE TABLE "host_projection" ("id" TEXT PRIMARY KEY NOT NULL, "old_name" TEXT NOT NULL DEFAULT \'\')',
    );
    await execSql(
      `INSERT INTO "host_projection" ("id", "old_name") VALUES ('row-1', 'before')`,
    );
    // Mark SDK migrations complete so rollback relies on the table-migrate savepoint.
    await ensureLocalSchemaMigrated(execSql);

    const tableSchema: SqlTableSchema = {
      ...defineSqlTableSchema(
        sqliteTable("host_projection", {
          id: text("id").primaryKey(),
          missingCol: text("missing_col").notNull().default(""),
        }),
      ),
      requiredColumns: ["missing_col"],
      migrate: async (txExecSql) => {
        await txExecSql(
          `UPDATE "host_projection" SET "old_name" = 'mutated' WHERE "id" = 'row-1'`,
        );
      },
    };

    await expect(ensureSqlTables(execSql, [tableSchema])).rejects.toThrow(
      /host_projection is obsolete/i,
    );
    expect(
      await execSql('SELECT "id", "old_name" FROM "host_projection"'),
    ).toEqual([{ id: "row-1", old_name: "before" }]);
  } finally {
    close();
  }
});

test("ensureSqlTables rolls back when a migrate hook throws and stays idempotent on re-ensure", async () => {
  const { close, execSql } = await createTestExecSql(
    "sql-table-schema-migrate-throw-and-idempotent",
  );
  try {
    await execSql(
      'CREATE TABLE "host_projection" ("id" TEXT PRIMARY KEY NOT NULL, "old_name" TEXT NOT NULL DEFAULT \'\')',
    );
    await execSql(
      `INSERT INTO "host_projection" ("id", "old_name") VALUES ('row-1', 'before')`,
    );
    await ensureLocalSchemaMigrated(execSql);

    const baseSchema = defineSqlTableSchema(
      sqliteTable("host_projection", {
        id: text("id").primaryKey(),
        newName: text("new_name").notNull().default(""),
      }),
    );

    let shouldThrow = true;
    const tableSchema: SqlTableSchema = {
      ...baseSchema,
      requiredColumns: ["new_name"],
      migrate: async (txExecSql) => {
        const { new_name: newName, old_name: oldName } = await readTableColumns(
          txExecSql,
          "host_projection",
        );
        if (oldName && !newName) {
          await txExecSql(
            'ALTER TABLE "host_projection" RENAME COLUMN "old_name" TO "new_name"',
          );
        }
        if (shouldThrow) {
          throw new Error("boom during migrate");
        }
      },
    };

    await expect(ensureSqlTables(execSql, [tableSchema])).rejects.toThrow(
      "boom during migrate",
    );
    expect(
      await execSql('SELECT "id", "old_name" FROM "host_projection"'),
    ).toEqual([{ id: "row-1", old_name: "before" }]);

    shouldThrow = false;
    await ensureSqlTables(execSql, [tableSchema]);
    resetConnectionSchemaMemo(execSql);
    await ensureSqlTables(execSql, [tableSchema]);
    expect(
      await execSql('SELECT "id", "new_name" FROM "host_projection"'),
    ).toEqual([{ id: "row-1", new_name: "before" }]);
  } finally {
    close();
  }
});
