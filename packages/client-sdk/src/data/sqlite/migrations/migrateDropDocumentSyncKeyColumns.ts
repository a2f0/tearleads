import type { ExecSql } from "../sqlExec";

/**
 * Every verdict is reached under the content key its update's signed
 * envelope commits to, so neither a void row nor a Loro read window
 * names the key it was read with. None of these columns is indexed or
 * part of a key. No step creates either table: each one's ensure does,
 * after migrating. A database at version 6 from before a table (step 6
 * shipped a day before the void table, two before the window table), a
 * pre-ledger database, or a backup any of them took lacks it, and
 * failing here would leave that database unopenable.
 */
export async function migrateDropDocumentSyncKeyColumns(
  execSql: ExecSql,
): Promise<void> {
  for (const table of ["document_void_updates", "document_loro_windows"]) {
    const columns = new Set(
      (await execSql(`SELECT name FROM pragma_table_info('${table}')`)).map(
        ({ name }) => String(name),
      ),
    );
    for (const column of ["content_key_epoch", "key_fingerprint"]) {
      if (!columns.has(column)) continue;
      await execSql(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
    }
  }
}
