import { deleteRestoredPurgedDocumentPlacements } from "../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { reconcileRestoredBackupDocumentsInStore } from "../../data/persistence/documents/documentsPersistence";
import { listDocumentPurgeCheckpointOrganizationsIfPresent } from "../../data/persistence/keyingCheckpoints/documentPurgeCheckpointPersistence";
import type { ExecSql } from "../../data/sqlite/sqlSchema";

/**
 * Reconciles restored remote-backed document rows against retained terminal
 * purge checkpoints and marks remaining remote-backed rows as restored from
 * backup so a first online sync preserves copies of documents purged since the
 * backup was taken instead of silently wiping them.
 *
 * Runs inside the backup restore transaction after `migrateLocalSchema`.
 */
export async function reconcileRestoredBackupDocuments(
  execSql: ExecSql,
): Promise<void> {
  const purgedOrganizationByDocumentId =
    await listDocumentPurgeCheckpointOrganizationsIfPresent(execSql);
  const purgedDocumentIds = await reconcileRestoredBackupDocumentsInStore({
    execSql,
    now: new Date().toISOString(),
    purgedOrganizationByDocumentId,
  });
  await deleteRestoredPurgedDocumentPlacements(execSql, purgedDocumentIds);
}
