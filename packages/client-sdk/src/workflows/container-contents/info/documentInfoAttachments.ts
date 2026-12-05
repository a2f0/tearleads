import { and, eq, isNull } from "drizzle-orm";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "../../../data/sqlite/schema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { DocumentInfoAttachment } from "./documentInfoTypes";

interface PendingAttachmentInfoRow {
  byteLength: number;
  createdAt: string;
  localId: string;
  mimeType: string | null;
  name: string;
  slotId: string;
  storageKey: string;
}

interface LocalAttachmentInfoRow {
  blobId: string | null;
  byteLength: number;
  localId: string;
  mimeType: string | null;
  slotId: string;
  storageKey: string;
  updatedAt: string;
}

function mapPendingAttachmentRow(
  row: PendingAttachmentInfoRow,
): DocumentInfoAttachment {
  return {
    attachmentKind: "pending",
    blobId: null,
    byteLength: row.byteLength,
    createdAt: row.createdAt,
    localId: row.localId,
    mimeType: row.mimeType,
    name: row.name,
    slotId: row.slotId,
    storageKey: row.storageKey,
    updatedAt: null,
  };
}

function mapLocalAttachmentRow(
  row: LocalAttachmentInfoRow,
): DocumentInfoAttachment {
  return {
    attachmentKind: "local",
    blobId: row.blobId,
    byteLength: row.byteLength,
    createdAt: null,
    localId: row.localId,
    mimeType: row.mimeType,
    name: null,
    slotId: row.slotId,
    storageKey: row.storageKey,
    updatedAt: row.updatedAt,
  };
}

export async function loadDocumentInfoAttachments(input: {
  execSql: ExecSql;
  localId: string;
}): Promise<DocumentInfoAttachment[]> {
  const { db } = getClientSQLitePersistenceRuntime(input.execSql);
  const [pendingRows, localRows] = await Promise.all([
    db
      .select({
        byteLength: documentPendingAttachments.byteLength,
        createdAt: documentPendingAttachments.createdAt,
        localId: documentPendingAttachments.localId,
        mimeType: documentPendingAttachments.mimeType,
        name: documentPendingAttachments.name,
        slotId: documentPendingAttachments.slotId,
        storageKey: documentPendingAttachments.storageKey,
      })
      .from(documentPendingAttachments)
      .where(eq(documentPendingAttachments.localId, input.localId))
      .orderBy(
        documentPendingAttachments.createdAt,
        documentPendingAttachments.slotId,
      ),
    db
      .select({
        blobId: documentAttachmentBlobProjection.blobId,
        byteLength: documentAttachmentBlobProjection.byteLength,
        localId: documentAttachmentBlobProjection.localId,
        mimeType: documentAttachmentBlobProjection.mimeType,
        slotId: documentAttachmentBlobProjection.slotId,
        storageKey: documentAttachmentBlobProjection.storageKey,
        updatedAt: documentAttachmentBlobProjection.updatedAt,
      })
      .from(documentAttachmentBlobProjection)
      .where(
        and(
          eq(documentAttachmentBlobProjection.localId, input.localId),
          // Unlinked slots keep their row as a pending-detach marker; the
          // document no longer has the attachment, so do not report it.
          isNull(documentAttachmentBlobProjection.detachedAt),
        ),
      )
      .orderBy(
        documentAttachmentBlobProjection.updatedAt,
        documentAttachmentBlobProjection.slotId,
      ),
  ]);

  return [
    ...pendingRows.map(mapPendingAttachmentRow),
    ...localRows.map(mapLocalAttachmentRow),
  ];
}
