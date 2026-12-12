import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Which local blobs have thumbnails in the identity's thumbnail namespace.
 *
 * A row is written after a source's thumbnails are, so a crash between the two
 * leaves a source without a row, which the thumbnail backfill draws again. A
 * row goes when orphan reclaim deletes its source's bytes. The thumbnails are
 * this device's cache, so backups neither carry nor replace this table.
 *
 * Columns:
 * - `storageKey`: Local blob storage key of the source attachment.
 * - `status`: `ready` when every size was written; `unrenderable` when the
 *   renderer could not draw the source, so the backfill does not try again.
 * - `mimeType`: Encoding shared by the source's thumbnails; null when
 *   `unrenderable`.
 */
export const blobThumbnails = sqliteTable("blob_thumbnails", {
  storageKey: text("storage_key").primaryKey(),
  status: text("status").$type<"ready" | "unrenderable">().notNull(),
  mimeType: text("mime_type"),
});

export const blobThumbnailTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(blobThumbnails),
];
