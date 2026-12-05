import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlSchema";

/**
 * Payload-free, device-local notices for automatic sync actions that leave no
 * queued write behind (such as reverting a folder move that exceeded a hard
 * structural bound). Listed in `DEVICE_LOCAL_TABLE_NAMES` so backups never
 * export or restore rows from another install.
 */
export const localSyncNotices = sqliteTable(
  "local_sync_notices",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    organizationId: text("organization_id"),
    objectId: text("object_id").notNull(),
    refusalCode: text("refusal_code").notNull(),
    message: text("message").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("local_sync_notices_created_at_idx").on(table.createdAt)],
);

export const localSyncNoticeTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(localSyncNotices),
];
