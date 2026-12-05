import { sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Immutable authority for a personal organization's signed replacement. */
export const organizationFounders = sqliteTable("organization_founders", {
  /** The personal organization, as named by its genesis policy state. */
  organizationId: text("organization_id").primaryKey(),
  /** User who signed the organization's genesis state: its founder. */
  userId: text("user_id").notNull(),
  /**
   * Hex SHA-256 fingerprint of the founder's root signing key. For a
   * device-signed genesis it comes from the founder's root identity, not the
   * signing device's key.
   */
  signingKeyFingerprint: text("signing_key_fingerprint").notNull(),
  /** Hex SHA-256 state hash of the organization's version 1 policy state. */
  genesisStateHash: text("genesis_state_hash").notNull(),
});
