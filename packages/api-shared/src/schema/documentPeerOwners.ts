import {
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * The user that owns each Loro peer of a document.
 *
 * A peer's committed frontier is the highest `end_counter` (exclusive) of its
 * `document_update_spans` rows. Under the document head lock, a write may
 * re-assert any peer's counters below that frontier, but only the peer's owner
 * may extend it.
 *
 * Like the span rows, these rows carry no foreign keys; a document purge
 * deletes both.
 */
export const documentPeerOwners = pgTable(
  "document_peer_owners",
  {
    /** Document whose Loro peer this row assigns. */
    documentId: uuid("document_id").notNull(),
    /**
     * The Loro peer id: an unsigned 64-bit integer encoded as an ASCII decimal
     * digit string, as in `document_update_spans.peer_id`.
     */
    peerId: text("peer_id").notNull(),
    /**
     * User whose accepted write claimed the peer while it had no owner; only
     * this user may extend the peer's committed frontier.
     */
    ownerUserId: uuid("owner_user_id").notNull(),
    /** Server-side timestamp of the claim. */
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      name: "document_peer_owners_pkey",
      columns: [table.documentId, table.peerId],
    }),
  ],
);
