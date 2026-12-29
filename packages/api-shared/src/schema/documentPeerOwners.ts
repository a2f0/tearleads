import {
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * The signing device (or root signing key) that owns each Loro peer of a
 * document.
 *
 * A peer's committed frontier is the highest `end_counter` (exclusive) of its
 * `document_update_spans` rows. Under the document head lock, a write may
 * re-assert any peer's counters below that frontier, while extending it
 * requires matching the peer's owning `(owner_user_id, owner_device_id,
 * owner_key_fingerprint)` triple — except for pre-purge billing-recovery
 * claims whose `owner_device_id` and `owner_key_fingerprint` are both
 * `"user-recovery"`, which any signing device of `owner_user_id` may extend.
 * `owner_device_id` stores `"root"` for the user's root signing key, the
 * stable 36-character lowercase device UUID from `user_devices` (stripped of
 * any `UserDeviceState` state hash so chain rotations preserve ownership),
 * `"user-recovery"` for an authorized personal billing-purge recovery claim,
 * or `""` for a fail-closed migrated row with no known write header.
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
     * User whose accepted write claimed the peer while it had no owner; paired
     * with `ownerDeviceId` and `ownerKeyFingerprint`.
     */
    ownerUserId: uuid("owner_user_id").notNull(),
    /**
     * Canonical device id that claimed the peer: `"root"` for the user's root
     * signing key, the 36-character lowercase UUID of a `user_devices` device,
     * `"user-recovery"` for an authorized personal billing-purge recovery
     * claim, or `""` for a fail-closed migrated row whose earliest update
     * lacked a stored write header.
     */
    ownerDeviceId: text("owner_device_id").notNull(),
    /**
     * Signing key fingerprint of the key that claimed the peer,
     * `"user-recovery"` for a billing-purge recovery claim, or `""` for a
     * fail-closed migrated row.
     */
    ownerKeyFingerprint: text("owner_key_fingerprint").notNull(),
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
