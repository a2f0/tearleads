import { BackupCreateKind } from "@tearleads/core";
import { getRustBackupClient } from "../shared/rustClient";
import {
  assertRestorableLocalSchemaLedger,
  LOCAL_SCHEMA_MIGRATIONS_TABLE,
} from "../sqlite/sqlSchema";
import { runRustBackup } from "./backupTableValidation";
import type { BackupIndex, BackupTable } from "./backupTypes";
import { validatePrincipalIdentityBackupTable } from "./principalBackupValidation";

function assertUniqueNames(
  entries: ReadonlyArray<{ readonly name: string }>,
  kind: "table" | "index",
): void {
  const seen = new Set<string>();
  for (const { name } of entries) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Backup schema lists ${kind} ${name} more than once.`);
    }
    seen.add(key);
  }
}

/**
 * Validates every backup `CREATE TABLE` and `CREATE [UNIQUE] INDEX` statement
 * via `tearleads-client` (`ClientBackupService.ValidateBackupCreateStatement`)
 * and refuses a backup whose local schema ledger this build cannot open.
 */
export function validateBackupSchema(input: {
  readonly indexes: ReadonlyArray<BackupIndex>;
  readonly tables: ReadonlyArray<BackupTable>;
}): void {
  assertUniqueNames(input.tables, "table");
  assertUniqueNames(input.indexes, "index");
  assertRestorableLocalSchemaLedger(
    input.tables.find(
      ({ name }) => name.toLowerCase() === LOCAL_SCHEMA_MIGRATIONS_TABLE,
    )?.rows ?? [],
  );
  const client = getRustBackupClient();
  for (const table of input.tables) {
    const response = runRustBackup(() =>
      client.validateBackupCreateStatement({
        hasTableName: false,
        kind: BackupCreateKind.TABLE,
        name: table.name,
        sql: table.sql,
        tableName: "",
      }),
    );
    validatePrincipalIdentityBackupTable(table, () => response.declaredColumns);
  }
  for (const index of input.indexes) {
    runRustBackup(() =>
      client.validateBackupCreateStatement({
        hasTableName: true,
        kind: BackupCreateKind.INDEX,
        name: index.name,
        sql: index.sql,
        tableName: index.tableName,
      }),
    );
  }
}
