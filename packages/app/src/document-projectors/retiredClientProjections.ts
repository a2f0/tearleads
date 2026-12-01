import type { ExecSql } from "@tearleads/client-sdk/sqlite";

/**
 * Derived SQLite projection tables retired in Epoch 4 (`#3497` / `E4-D2`):
 * editors read Loro state, Explorer reads `document_projection`, and Search
 * reads `document_search_content`. Local schema migration step 21 drops them
 * once on upgrade boot, and `replaceDatabaseFromBackup` calls this helper so a
 * restored backup never leaves lingering plaintext fields (such as `card_last4`)
 * behind.
 */
export const RETIRED_APP_CLIENT_PROJECTION_TABLES = [
  "birth_certificate_projection",
  "credit_card_projection",
  "driver_license_projection",
  "passport_projection",
] as const;

const RETIRED_TABLE_SET: ReadonlySet<string> = new Set(
  RETIRED_APP_CLIENT_PROJECTION_TABLES,
);

export async function dropRetiredAppClientProjectionTables(
  execSql: ExecSql,
): Promise<void> {
  const rows = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (${RETIRED_APP_CLIENT_PROJECTION_TABLES.map(() => "?").join(", ")})`,
    [...RETIRED_APP_CLIENT_PROJECTION_TABLES],
  );
  for (const { name } of rows) {
    if (typeof name === "string" && RETIRED_TABLE_SET.has(name)) {
      await execSql(`DROP TABLE IF EXISTS "${name}"`);
    }
  }
}
