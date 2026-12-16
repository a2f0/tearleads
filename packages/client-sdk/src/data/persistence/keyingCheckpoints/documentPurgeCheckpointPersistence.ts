import { KeyingVerificationError } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { documentPurgeCheckpoints } from "../../sqlite/schema/keyingCheckpointSchema";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";

export interface DocumentPurgeCheckpoint {
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly organizationId: string;
  readonly purgeEventHash: string;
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
