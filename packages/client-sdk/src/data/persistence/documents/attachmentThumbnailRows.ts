import {
  readRowNullableString,
  readRowNumber,
  readRowString,
} from "../../sqlite/rows/sqlRowReaders";
import { blobThumbnailTables } from "../../sqlite/schema/blobThumbnailSchema";
import { documentProjectionTables } from "../../sqlite/schema/documentProjectionSchema";
import type { ExecSql } from "../../sqlite/sqlExec";
import { ensureSqlTables } from "../../sqlite/sqlTableSchema";

export type BlobThumbnailStatus = "ready" | "unrenderable";

export interface BlobThumbnailCandidate {
  readonly mimeType: string;
  readonly storageKey: string;
}

/** The thumbnail table and the attachment tables its backfill reads. */
export async function ensureBlobThumbnailTables(
  execSql: ExecSql,
): Promise<void> {
  await ensureSqlTables(execSql, [
    ...documentProjectionTables,
    ...blobThumbnailTables,
  ]);
}

/** The encoding of a source's thumbnails, or null when it has none. */
export async function readReadyBlobThumbnailMimeType(
  execSql: ExecSql,
  storageKey: string,
): Promise<string | null> {
  const rows = await execSql(
    `SELECT mime_type AS mimeType
     FROM blob_thumbnails
     WHERE storage_key = ? AND status = 'ready'`,
    [storageKey],
  );
  const row = rows[0];
  return row ? readRowNullableString(row, "mimeType") : null;
}

export async function recordBlobThumbnail(
  execSql: ExecSql,
  input: {
    readonly mimeType: string | null;
    readonly status: BlobThumbnailStatus;
    readonly storageKey: string;
  },
): Promise<void> {
  await execSql(
    `INSERT INTO blob_thumbnails (storage_key, status, mime_type)
     VALUES (?, ?, ?)
     ON CONFLICT (storage_key) DO UPDATE SET
       status = excluded.status,
       mime_type = excluded.mime_type`,
    [input.storageKey, input.status, input.mimeType],
  );
}

/** Deletes a source's row; reports whether it had one. */
export async function deleteBlobThumbnailRow(
  execSql: ExecSql,
  storageKey: string,
): Promise<boolean> {
  const deleted = await execSql(
    "DELETE FROM blob_thumbnails WHERE storage_key = ? RETURNING storage_key",
    [storageKey],
  );
  return deleted.length > 0;
}

// Held attachments, committed or still uploading, that have no row yet and
// whose type may get a thumbnail. The match is looser than
// `isBlobThumbnailSourceType`, which decides: the backfill records a type it
// rejects as unrenderable, so the source is not listed again.
const CANDIDATES_FROM = `
  FROM (
    SELECT storage_key, mime_type
    FROM document_attachment_blob_projection
    WHERE detached_at IS NULL
    UNION ALL
    SELECT storage_key, mime_type
    FROM document_pending_attachments
  ) AS source
  WHERE (lower(trim(source.mime_type)) LIKE 'image/%'
         OR lower(trim(source.mime_type)) LIKE 'application/pdf%')
    AND NOT EXISTS (
      SELECT 1 FROM blob_thumbnails AS thumbnail
      WHERE thumbnail.storage_key = source.storage_key
    )`;

export async function countBlobThumbnailCandidates(
  execSql: ExecSql,
): Promise<number> {
  const rows = await execSql(
    `SELECT COUNT(DISTINCT source.storage_key) AS total ${CANDIDATES_FROM}`,
  );
  const row = rows[0];
  return row ? readRowNumber(row, "total") : 0;
}

/** The next candidates after `after` in key order, so a pass moves past skips. */
export async function listBlobThumbnailCandidates(
  execSql: ExecSql,
  input: { readonly after: string | null; readonly limit: number },
): Promise<BlobThumbnailCandidate[]> {
  const rows = await execSql(
    `SELECT source.storage_key AS storageKey, MIN(source.mime_type) AS mimeType
     ${CANDIDATES_FROM}
       AND source.storage_key > ?
     GROUP BY source.storage_key
     ORDER BY source.storage_key
     LIMIT ?`,
    [input.after ?? "", input.limit],
  );
  return rows.map((row) => ({
    mimeType: readRowString(row, "mimeType"),
    storageKey: readRowString(row, "storageKey"),
  }));
}
