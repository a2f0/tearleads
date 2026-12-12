import type { DocumentListAvatar } from "../../documents/documentSummary";
import { readRowNonEmptyString } from "../../sqlite/rows/sqlRowReaders";

/**
 * A document's avatar as a JSON object: the attachment its projection chose
 * (`document_avatar_projection`) and that attachment's bytes on this device.
 * Null for a document without an avatar, and until the avatar's bytes are
 * local. `localIdSql` names the document's local id in the surrounding query.
 */
export function documentAvatarSql(localIdSql: string): string {
  return `(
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
      WHERE av.local_id = ${localIdSql}
    )`;
}

/** {@link documentAvatarSql} as a column named `avatar`. */
export function documentAvatarColumnSql(localIdSql: string): string {
  return `${documentAvatarSql(localIdSql)} AS avatar`;
}

// The column's JSON object, read without trusting its shape.
function toDocumentListAvatar(value: unknown): DocumentListAvatar | null {
  if (typeof value !== "object" || value === null) return null;
  const byteLength: unknown = Reflect.get(value, "byteLength");
  const mimeType: unknown = Reflect.get(value, "mimeType");
  const storageKey: unknown = Reflect.get(value, "storageKey");
  if (
    typeof storageKey !== "string" ||
    storageKey.length === 0 ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    (mimeType !== null && typeof mimeType !== "string")
  ) {
    return null;
  }
  return { byteLength, mimeType, storageKey };
}

/** The avatar a row's `avatar` column names, or null when it has none. */
export function readDocumentListAvatar(
  row: Record<string, unknown>,
): DocumentListAvatar | null {
  const json = readRowNonEmptyString(row, "avatar");
  if (json === null) return null;
  try {
    return toDocumentListAvatar(JSON.parse(json));
  } catch {
    return null;
  }
}
