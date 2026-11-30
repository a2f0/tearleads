import type {
  DocumentClientProjectionDefinition,
  DocumentClientProjectionSaveInput,
} from "@tearleads/client-sdk";
import {
  defineSqlTableSchema,
  type ExecSql,
  getSQLitePersistenceRuntime,
} from "@tearleads/client-sdk/sqlite";
import { eq } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

type ProjectionTable = SQLiteTable & { readonly localId: SQLiteColumn };

/** Read lowercase column names for an existing projection table, or empty if absent. */
export async function readProjectionTableColumns(
  execSql: ExecSql,
  tableName: string,
): Promise<Set<string>> {
  const rows = await execSql("SELECT name FROM pragma_table_info(?)", [
    tableName,
  ]);
  return new Set(
    rows
      .map(({ name }) => name)
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.toLowerCase()),
  );
}

/**
 * A per-kind SQL client projection: upsert the projected row on save, delete
 * by localId on delete. `toRow` — the fold from the document's structured
 * fields to the table's row — is the only per-kind part.
 */
export function createDocumentSqlProjection<Table extends ProjectionTable>(
  table: Table,
  toRow: (input: DocumentClientProjectionSaveInput) => Table["$inferInsert"],
  options?: {
    readonly requiredColumns?: ReadonlyArray<string> | undefined;
    readonly migrate?: ((execSql: ExecSql) => Promise<void>) | undefined;
  },
): DocumentClientProjectionDefinition {
  const tableSchema = defineSqlTableSchema(table);
  return {
    tables: [
      {
        ...tableSchema,
        ...(options?.requiredColumns
          ? { requiredColumns: options.requiredColumns }
          : {}),
        ...(options?.migrate ? { migrate: options.migrate } : {}),
      },
    ],
    async save(input) {
      const row = toRow(input);
      await getSQLitePersistenceRuntime(input.execSql).runMutation(
        async (db) => {
          await db
            .insert(table)
            .values(row)
            .onConflictDoUpdate({ set: row, target: table.localId })
            .run();
        },
      );
    },
    async delete(input) {
      await getSQLitePersistenceRuntime(input.execSql).runMutation(
        async (db) => {
          await db.delete(table).where(eq(table.localId, input.localId)).run();
        },
      );
    },
  };
}
