import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Additional link targets of a document placement intent in `localIntents`,
 * keyed by that intent's current revision id and settled with it.
 *
 * Columns:
 * - `intentId`: `localIntents.id` of the intent's current revision. Each
 *   enqueue rewrites the intent's targets under its new id.
 * - `operation`: `link` adds the document to the container (optimistic, not
 *   yet accepted by the server); `unlink` removes a server-accepted link;
 *   `keep` retains an already-server-accepted link during a
 *   `replace_linked_containers` placement.
 * - `containerId`: Container the document is linked to, unlinked from, or
 *   retained in, besides the intent's target container.
 */
export const documentIntentLinkTargets = sqliteTable(
  "document_intent_link_targets",
  {
    intentId: text("intent_id").notNull(),
    operation: text("operation", { enum: ["link", "unlink", "keep"] })
      .notNull()
      .default("link"),
    containerId: text("container_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.intentId, table.containerId] })],
);
