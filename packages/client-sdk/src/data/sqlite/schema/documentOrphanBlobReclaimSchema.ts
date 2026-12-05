import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema } from "../sqlTableSchema";

/**
 * Durable byte-reclamation queue populated before orphan attachment rows go.
 *
 * Columns:
 * - `storageKey`: Local blob storage key whose bytes may be deleted. The
 *   reclaimer deletes the bytes unless a pending or projected attachment row
 *   still names the key, then removes the row; a failed delete leaves it for
 *   a later pass.
 */
export const documentOrphanBlobReclaims = sqliteTable(
  "document_orphan_blob_reclaims",
  { storageKey: text("storage_key").primaryKey() },
);

export const documentOrphanBlobReclaimTable = defineSqlTableSchema(
  documentOrphanBlobReclaims,
);
