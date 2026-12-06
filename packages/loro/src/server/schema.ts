import { type InferSelectModel, sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * One row per server document: the anchor of its encrypted Loro history in
 * `document_updates` and the counters listings read without scanning it. The
 * server stores only ciphertext and signed metadata; it never decrypts a
 * document.
 *
 * Columns:
 * - `id`: Document id.
 * - `attributionRevision`: Advances with every accepted update (through the
 *   `count_document_updates` trigger). Edit-attribution `ETag`s and range
 *   cursors carry it, so a page read across a new write fails instead of
 *   mixing histories.
 * - `attributionIncarnation`: Random at creation. Edit-attribution responses
 *   and cursors carry it as the document incarnation.
 * - `createdByFingerprint`: Signing-key fingerprint of the session that
 *   created the document.
 * - `createdAt`: Server-side creation timestamp.
 * - `discoveryOrder`: Publication position stamped when a change to the
 *   document commits; discovery listings page in this order.
 * - `updatedAt`: Last change, stamped by every accepted update.
 */
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    attributionRevision: integer("attribution_revision").default(0).notNull(),
    attributionIncarnation: uuid("attribution_incarnation")
      .defaultRandom()
      .notNull(),
    createdByFingerprint: text("created_by_fingerprint").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    discoveryOrder: bigint("discovery_order", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    // How many `document_updates` rows the document holds, kept by the
    // `count_document_updates` trigger in the inserting transaction, so a
    // listing reads it without scanning the document's history.
    updateCount: integer("update_count").default(0).notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("documents_discovery_idx").on(table.discoveryOrder, table.id),
    index("documents_updated_at_id_idx").on(table.updatedAt, table.id),
  ],
);

/**
 * Each document's encrypted Loro update history: one row per accepted update.
 * A row holds ciphertext the server never decrypts and the signed metadata it
 * validates before committing: version-vector spans, dependencies, and the
 * plaintext hash.
 *
 * Columns:
 * - `sequence`: Commit order, assigned by the database; sync pulls page by it.
 * - `id`: Update id chosen by the writer. Unique, so a retried upload of an
 *   accepted update is compared with the stored row instead of stored twice.
 * - `documentId`: The document the update belongs to.
 * - `accessEpoch`: The document access epoch the update was accepted under.
 * - `authorFingerprint`: Fingerprint of the key the update's write header was
 *   verified under: the writer's root key or one of their devices' keys.
 * - `encryptedData`: The encrypted Loro update bytes.
 * - `byteLength`: UTF-8 byte length of `encryptedData`.
 * - `partialStartVersionVector` / `partialEndVersionVector`: The version-vector
 *   span the update covers, as its writer signed it.
 * - `plaintextHash`: The writer's per-record keyed hash of the plaintext update.
 * - `createdAt`: When the server stored the update.
 */
export const documentUpdates = pgTable(
  "document_updates",
  {
    sequence: integer("sequence").generatedAlwaysAsIdentity().primaryKey(),
    id: uuid("id").notNull().unique(),
    documentId: uuid("document_id").notNull(),
    accessEpoch: integer("access_epoch").notNull(),
    authorFingerprint: text("author_fingerprint").notNull(),
    encryptedData: text("encrypted_data").notNull(),
    byteLength: integer("byte_length").notNull(),
    partialStartVersionVector: text("partial_start_version_vector").notNull(),
    partialEndVersionVector: text("partial_end_version_vector").notNull(),
    // The ops the update depends on outside itself, as its writer signed
    // them: committed when it was accepted, and what readers check the
    // payload's own dependencies against.
    dependencyVersionVector: text("dependency_version_vector").notNull(),
    plaintextHash: text("plaintext_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("document_updates_document_sequence_idx").on(
      table.documentId,
      table.sequence,
    ),
  ],
);

/**
 * The Loro peer counters each stored update covers: one row per update and
 * peer, decoded from its signed version vectors. Peer-ownership checks and
 * edit attribution read these without decrypting anything.
 *
 * Columns:
 * - `documentId`: The document the update belongs to.
 * - `updateId`: The update (`document_updates.id`).
 * - `peerId`: The Loro peer id: an unsigned 64-bit integer encoded as an ASCII
 *   decimal digit string.
 * - `startCounter` / `endCounter`: The half-open counter range the update
 *   covers for that peer.
 */
export const documentUpdateSpans = pgTable(
  "document_update_spans",
  {
    documentId: uuid("document_id").notNull(),
    updateId: uuid("update_id").notNull(),
    peerId: text("peer_id").notNull(),
    startCounter: integer("start_counter").notNull(),
    endCounter: integer("end_counter").notNull(),
  },
  (table) => [
    index("document_update_spans_peer_counter_idx").on(
      table.documentId,
      table.peerId,
      table.endCounter,
    ),
    uniqueIndex("document_update_spans_update_peer_idx").on(
      table.updateId,
      table.peerId,
    ),
  ],
);

export type DocumentRecord = InferSelectModel<typeof documents>;
export type DocumentUpdateRecord = InferSelectModel<typeof documentUpdates>;
export type DocumentUpdateSpanRecord = InferSelectModel<
  typeof documentUpdateSpans
>;
