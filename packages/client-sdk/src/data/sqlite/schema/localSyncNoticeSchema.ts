import { index, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Payload-free, device-local notices explaining automatic local state changes
 * that leave no queued intent behind (such as reverting a queued folder move
 * refused for a structural limit). Listed in `DEVICE_LOCAL_TABLE_NAMES` so
 * `.tbu` backups neither export nor replace it.
 */
export const localSyncNotices = sqliteTable(
  "local_sync_notices",
  {
    id: text("id").notNull(),
    kind: text("kind").notNull(),
    organizationId: text("organization_id"),
    objectId: text("object_id").notNull(),
    refusalCode: text("refusal_code").notNull(),
    message: text("message").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("local_sync_notices_created_at_idx").on(table.createdAt),
  ],
);

export const localSyncNoticeTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(localSyncNotices),
];
