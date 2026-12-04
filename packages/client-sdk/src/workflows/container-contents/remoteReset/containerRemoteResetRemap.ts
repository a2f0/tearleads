import { inArray, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { containers } from "../../../data/sqlite/schema";
import { remoteResetBatches } from "../../../data/sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../data/sqlite/sqlitePersistenceRuntime";

/**
 * Builds a batched SQLite `CASE column WHEN ... THEN ... ELSE column END`
 * expression for remapping primary or foreign keys in one statement per batch.
 */
export function sqlCaseText(
  column: SQLiteColumn,
  entries: readonly (readonly [string, string])[],
): SQL {
  const parts: SQL[] = [sql`CASE ${column}`];
  for (const [whenValue, thenValue] of entries) {
    parts.push(sql` WHEN ${whenValue} THEN ${thenValue}`);
  }
  parts.push(sql` ELSE ${column} END`);
  return sql.join(parts, sql.raw(""));
}

/**
 * Returns derived replacement container ids that already exist in
 * `replacementOrganizationId` (for example, when a second owner device already
 * hydrated the replacement organization before running local purge recovery).
 */
export async function findExistingReplacementContainerIds(input: {
  readonly replacementOrganizationId: string;
  readonly targetIds: readonly string[];
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<Set<string>> {
  const existing = new Set<string>();
  const uniqueTargets = [...new Set(input.targetIds)];
  for (const batch of remoteResetBatches(uniqueTargets)) {
    const rows = await input.tx
      .select({
        id: containers.id,
        organizationId: containers.organizationId,
      })
      .from(containers)
      .where(inArray(containers.id, batch));
    for (const row of rows) {
      if (!row.id) continue;
      if (row.organizationId !== input.replacementOrganizationId) {
        throw new Error(
          `Replacement container id ${row.id} collided with another organization`,
        );
      }
      existing.add(row.id);
    }
  }
  return existing;
}
