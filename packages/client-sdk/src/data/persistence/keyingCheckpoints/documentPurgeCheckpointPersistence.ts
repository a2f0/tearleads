import { KeyingVerificationError } from "@tearleads/crypto";
import { eq, inArray } from "drizzle-orm";
import { readRowString } from "../../sqlite/rows/sqlRowReaders";
import { documentPurgeCheckpoints } from "../../sqlite/schema/keyingCheckpointSchema";
import { sqliteRowsPerStatement } from "../../sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../sqlite/sqlSchema";

export interface DocumentPurgeCheckpoint {
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly organizationId: string;
  readonly purgeEventHash: string;
}

/** Whether the document was permanently purged, read in the caller's transaction. */
export async function hasDocumentPurgeCheckpointInTransaction(
  tx: ClientSQLiteTransactionScope,
  documentId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ documentId: documentPurgeCheckpoints.documentId })
    .from(documentPurgeCheckpoints)
    .where(eq(documentPurgeCheckpoints.documentId, documentId))
    .limit(1);
  return row !== undefined;
}

/** The document ids among `documentIds` that carry a purge checkpoint. */
export async function listPurgedDocumentIdsInTransaction(
  tx: ClientSQLiteTransactionScope,
  documentIds: ReadonlyArray<string>,
): Promise<Set<string>> {
  const purged = new Set<string>();
  const unique = Array.from(new Set(documentIds));
  const chunkSize = sqliteRowsPerStatement(1);
  for (let offset = 0; offset < unique.length; offset += chunkSize) {
    const rows = await tx
      .select({ documentId: documentPurgeCheckpoints.documentId })
      .from(documentPurgeCheckpoints)
      .where(
        inArray(
          documentPurgeCheckpoints.documentId,
          unique.slice(offset, offset + chunkSize),
        ),
      );
    for (const row of rows) purged.add(row.documentId);
  }
  return purged;
}

export async function storeDocumentPurgeCheckpointInTransaction(
  tx: ClientSQLiteTransactionScope,
  checkpoint: DocumentPurgeCheckpoint,
  updatedAt: string,
): Promise<void> {
  const [stored] = await tx
    .select({
      documentManifestHash: documentPurgeCheckpoints.documentManifestHash,
      organizationId: documentPurgeCheckpoints.organizationId,
      purgeEventHash: documentPurgeCheckpoints.purgeEventHash,
    })
    .from(documentPurgeCheckpoints)
    .where(eq(documentPurgeCheckpoints.documentId, checkpoint.documentId))
    .limit(1);
  if (stored) {
    if (
      stored.documentManifestHash !== checkpoint.documentManifestHash ||
      stored.organizationId !== checkpoint.organizationId ||
      stored.purgeEventHash !== checkpoint.purgeEventHash
    ) {
      throw new KeyingVerificationError(
        "equivocation",
        "Document purge checkpoint conflicts with the verified terminal event",
      );
    }
    return;
  }
  await tx
    .insert(documentPurgeCheckpoints)
    .values({ ...checkpoint, updatedAt })
    .run();
}

/**
 * Lists retained purge checkpoints as `documentId -> organizationId` inside a
 * backup restore transaction without creating tables that the restored backup
 * does not contain.
 */
export async function listDocumentPurgeCheckpointOrganizationsIfPresent(
  execSql: ExecSql,
): Promise<Map<string, string>> {
  const present = await execSql(
    `SELECT 1 AS ok FROM sqlite_master
      WHERE type = 'table' AND name = 'document_purge_checkpoints'
      LIMIT 1`,
  );
  if (present.length === 0) {
    return new Map();
  }
  const rows = await execSql(
    `SELECT document_id, organization_id FROM "document_purge_checkpoints"`,
  );
  const byDocumentId = new Map<string, string>();
  for (const row of rows) {
    const documentId = readRowString(row, "document_id");
    const organizationId = readRowString(row, "organization_id");
    if (documentId) {
      byDocumentId.set(documentId, organizationId);
    }
  }
  return byDocumentId;
}
