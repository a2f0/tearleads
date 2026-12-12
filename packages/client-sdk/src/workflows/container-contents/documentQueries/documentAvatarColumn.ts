import { readRowNonEmptyString } from "../../../data/sqlite/rows/sqlRowReaders";
import type { DocumentListAvatar } from "./types";

/**
 * A listed document's avatar as one JSON column: the attachment its
 * projection chose (`document_avatar_projection`) and that attachment's bytes
 * on this device. Null for a document without an avatar, and until the
 * avatar's bytes are local. Selected beside `d.*` of `document_projection d`.
 */
export const DOCUMENT_AVATAR_COLUMN_SQL = `(
      SELECT json_object(
        'byteLength', ab.byte_length,
        'mimeType', ab.mime_type,
        'storageKey', ab.storage_key
      )
      FROM document_avatar_projection av
      INNER JOIN document_attachment_blob_projection ab
        ON ab.local_id = av.local_id
        AND ab.slot_id = av.slot_id
        AND ab.detached_at IS NULL
      WHERE av.local_id = d.local_id
    ) AS avatar`;

function isDocumentListAvatar(value: unknown): value is DocumentListAvatar {
  if (typeof value !== "object" || value === null) return false;
  const { byteLength, mimeType, storageKey } = value as Record<string, unknown>;
  return (
    typeof storageKey === "string" &&
    storageKey.length > 0 &&
    Number.isSafeInteger(byteLength) &&
    (mimeType === null || typeof mimeType === "string")
  );
}

/** The avatar a row's `avatar` column names, or null when it has none. */
export function readDocumentListAvatar(
  row: Record<string, unknown>,
): DocumentListAvatar | null {
  const json = readRowNonEmptyString(row, "avatar");
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return isDocumentListAvatar(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
