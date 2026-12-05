import { pgTable, text } from "drizzle-orm/pg-core";

/** Untrusted proof material; only a locally verified root grants authority. */
export const principalHistoryIndexNodes = pgTable(
  "principal_history_index_nodes",
  {
    /**
     * Hex SHA-256 of this interior node of a principal-history hash tree,
     * computed from `leftHash` and `rightHash`. The node's content address.
     */
    hash: text("hash").primaryKey(),
    /** Left child: a principal-state leaf hash or another node's `hash`. */
    leftHash: text("left_hash").notNull(),
    /** Right child: a principal-state leaf hash or another node's `hash`. */
    rightHash: text("right_hash").notNull(),
  },
);
