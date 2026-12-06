import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * App-owned SQLite projection of contact documents for fast Contacts listing.
 *
 * `contactClientProjection` upserts one row per contact document on save and
 * deletes it when the document is removed. `loadProjectedContacts` joins it
 * with `documents` to compute write access for each listed contact.
 *
 * Columns:
 * - `localId`: Local document id matching `documents.local_id`.
 * - `documentId`: Server document id once synced, or `null` while local-only.
 * - `containerId`: Container holding the contact document, or `null` when
 *   unplaced.
 * - `firstName` / `lastName` / `nickname` / `birthday`: Projected contact name
 *   and birthday fields from the document's structured fields; empty string
 *   when unset.
 * - `userId`: Tearleads user id for a linked contact, or `null` for an
 *   external contact.
 * - `encapsulationPublicKey`: Contact's ML-KEM encapsulation public key when
 *   recorded on the contact document, or `null`.
 * - `isSelf`: `1` when the contact represents the signed-in user's own self
 *   contact, `0` otherwise.
 * - `updatedAt`: ISO-8601 timestamp of the document save that last updated the
 *   projected row.
 *
 * Indexes:
 * - `containerId` serves container-scoped contact listing in
 *   `loadProjectedContacts`.
 */
export const contactProjection = sqliteTable(
  "contact_projection",
  {
    localId: text("local_id").primaryKey(),
    documentId: text("document_id"),
    containerId: text("container_id"),
    firstName: text("first_name").notNull().default(""),
    lastName: text("last_name").notNull().default(""),
    nickname: text("nickname").notNull().default(""),
    birthday: text("birthday").notNull().default(""),
    userId: text("user_id"),
    encapsulationPublicKey: text("encapsulation_public_key"),
    isSelf: integer("is_self").notNull().default(0),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("contact_projection_container_idx").on(table.containerId)],
);
