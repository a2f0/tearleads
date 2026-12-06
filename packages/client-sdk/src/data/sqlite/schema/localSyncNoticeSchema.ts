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
    /** Notice id: a random UUID unless the writer supplies one. */
    id: text("id").primaryKey(),
    /**
     * What the automatic action was. `container_move_reverted` is the only
     * kind, and a row of any other kind is skipped when notices are listed.
     */
    kind: text("kind").notNull(),
    /**
     * Organization of the affected object, or null when it has none. A
     * listing shows the current organization's notices and those with none,
     * plus, when given the accessible organizations, those whose organization
     * is not among them.
     */
    organizationId: text("organization_id"),
    /** Id of the affected object, such as the folder whose move reverted. */
    objectId: text("object_id").notNull(),
    /**
     * Sync refusal code (`SyncRefusalCode`) that explains the action. An
     * unknown code reads as `server_rejected`.
     */
    refusalCode: text("refusal_code").notNull(),
    /** User-facing explanation, such as why a folder move was reverted. */
    message: text("message").notNull(),
    /**
     * When the notice was recorded, as ISO-8601 text. Only the newest 200
     * notices are kept.
     */
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("local_sync_notices_created_at_idx").on(table.createdAt)],
);

export const localSyncNoticeTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(localSyncNotices),
];
