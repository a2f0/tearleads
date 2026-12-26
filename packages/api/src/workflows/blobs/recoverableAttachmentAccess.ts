import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  attachmentBindings,
  blobContentWriteHeaders,
  blobs,
} from "@tearleads/api-shared/schema";
import { and, eq, exists, isNotNull, sql } from "drizzle-orm";
import {
  KeyingReadAccessError,
  type ReadableBlobRow,
  resolveWritableDocumentAccess,
} from "../keyingReadAccess";

/**
 * SQL predicate identifying detached `attachment_bindings` rows that hold
 * complete client-verifiable recovery material (signed binding event, signed
 * write header, and a wrap target for this binding on the blob's latest
 * content-key epoch). Shared across the recoverable list, download, and bytes
 * routes so pagination never truncates behind unrecoverable rows and download
 * scope matches list scope.
 */
export function recoverableAttachmentBindingHasMaterialSql(
  executor: DatabaseSession,
) {
  const hasStoredBindingEvent = exists(
    executor
      .select({ one: sql`1` })
      .from(accessEvents)
      .where(
        eq(accessEvents.eventHash, attachmentBindings.attachmentEventHash),
      ),
  );
  const hasStoredWriteHeader = exists(
    executor
      .select({ one: sql`1` })
      .from(blobContentWriteHeaders)
      .where(eq(blobContentWriteHeaders.recordId, attachmentBindings.blobId)),
  );
  const hasLatestEpochBindingTarget = sql`EXISTS (
    SELECT 1
    FROM "blob_content_key_epochs" AS bcke
    INNER JOIN "blob_content_key_targets" AS bckt
      ON bckt."blob_content_key_epoch_id" = bcke."id"
      AND bckt."bundle_target_hash" = bcke."target_hash"
    WHERE bcke."id" = (
      SELECT latest."id"
      FROM "blob_content_key_epochs" AS latest
      WHERE latest."blob_id" = ${attachmentBindings.blobId}
      ORDER BY latest."content_key_epoch" DESC
      LIMIT 1
    )
      AND bckt."binding_id" = ${attachmentBindings.id}
      AND bckt."document_id" = ${attachmentBindings.documentId}
  )`;
  return and(
    isNotNull(attachmentBindings.detachedAt),
    isNotNull(attachmentBindings.attachmentEventHash),
    isNotNull(attachmentBindings.documentManifestHash),
    hasStoredBindingEvent,
    hasStoredWriteHeader,
    hasLatestEpochBindingTarget,
  );
}

/**
 * Resolves write access on `documentId` first, then verifies that `blobId`
 * has a detached attachment binding on that document whose `blobs` row still
 * survives and still holds complete recovery material (including a target on
 * the blob's latest content-key epoch).
 */
export async function resolveRecoverableDocumentBlobAccess(input: {
  readonly blobId: string;
  readonly documentId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<ReadableBlobRow> {
  await resolveWritableDocumentAccess({
    documentId: input.documentId,
    executor: input.executor,
    userId: input.userId,
  });

  const [row] = await input.executor
    .select({
      blobId: blobs.id,
      byteLength: blobs.byteLength,
      bytesMissingAt: blobs.bytesMissingAt,
      sha256: blobs.sha256,
      storageKey: blobs.storageKey,
    })
    .from(attachmentBindings)
    .innerJoin(blobs, eq(blobs.id, attachmentBindings.blobId))
    .where(
      and(
        eq(attachmentBindings.documentId, input.documentId),
        eq(attachmentBindings.blobId, input.blobId),
        recoverableAttachmentBindingHasMaterialSql(input.executor),
      ),
    )
    .limit(1);

  if (!row) {
    throw new KeyingReadAccessError("Blob not found", 404);
  }

  return row;
}
