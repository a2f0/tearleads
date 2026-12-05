import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Durable idempotency markers for document syncs that apply inline rekeys. */
export const documentInlineRekeyCommits = pgTable(
  "document_inline_rekey_commits",
  {
    /** Surrogate database primary key. */
    id: uuid("id").defaultRandom().primaryKey(),
    /**
     * Client-computed hex SHA-256 identifying a sync that carries container
     * rekeys, over the document id, the id of the first pending update it
     * sends, and the document key target hash the rekeys replace. The sync
     * reserves it before applying the rekeys, so a replay is refused as an
     * update id conflict instead of rekeying twice.
     */
    commitId: text("commit_id").notNull(),
    /** Document the sync wrote; unique with `commitId`. */
    documentId: uuid("document_id").notNull(),
    /** Server-side insertion timestamp. */
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("document_inline_rekey_commits_document_commit_idx").on(
      table.documentId,
      table.commitId,
    ),
  ],
);
