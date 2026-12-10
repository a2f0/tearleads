import type { ExecSql } from "../sqlExec";
import type { LocalSchemaMigrationContext } from "./localSchemaMigrationTypes";

/**
 * Step 27: add `user_device_chain_checkpoints.verified_progress`, the
 * verified chain a checkpoint pins. It starts null, so the first read of each
 * chain after the step still verifies from genesis and then stores it.
 *
 * The table is device-local: a restore keeps the install's own copy while
 * taking the backup's ledger, so the column may already be there.
 */
export async function migrateAddDeviceChainProgress(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
): Promise<void> {
  if (!(await context.hasTable("user_device_chain_checkpoints"))) return;
  const column = await execSql(
    "SELECT name FROM pragma_table_info('user_device_chain_checkpoints') WHERE name = 'verified_progress'",
  );
  if (column.length > 0) return;
  await execSql(
    'ALTER TABLE "user_device_chain_checkpoints" ADD COLUMN "verified_progress" TEXT',
  );
}
