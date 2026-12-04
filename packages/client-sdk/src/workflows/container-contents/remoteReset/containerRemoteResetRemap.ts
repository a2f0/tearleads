import { inArray } from "drizzle-orm";
import { containers } from "../../../data/sqlite/schema";
import { remoteResetBatches } from "../../../data/sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../data/sqlite/sqlitePersistenceRuntime";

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
