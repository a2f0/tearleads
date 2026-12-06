import type {
  SealedUserKeyring,
  SignedUserDeviceState,
  UserKeyEnvelope,
} from "@tearleads/crypto";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./users";

/**
 * A user's signed device chain (per-device keys and user key epochs): one row
 * per state, append-only.
 *
 * The API verifies every state against the user's registered root identity
 * and the stored predecessor before inserting it, so a stored row is a state
 * the chain rules accepted. Clients still verify what they are served.
 *
 * Columns:
 * - `userId` / `version` / `stateHash` / `prevStateHash`: The chain position.
 * - `keyEpoch` / `userEncryptionKeyFingerprint`: The state's key epoch, and
 *   the fingerprint of that epoch's user encryption public key, set on every
 *   state of the epoch.
 * - `userEncryptionPublicKey`: The epoch's public key, on the state that opens
 *   the epoch and null on every other.
 * - `state`: The signed state verbatim, signature included.
 * - `keyEnvelopes` / `sealedUserKeyring`: What only the user's own devices
 *   need. Kept on the head alone and cleared when a successor is stored, since
 *   a superseded state's envelopes wrap nothing a device should still fetch.
 * - `createdAt`: Server-side insertion timestamp; not part of the signed
 *   state.
 */
export const userDeviceStates = pgTable(
  "user_device_states",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    version: bigint("version", { mode: "number" }).notNull(),
    stateHash: text("state_hash").notNull(),
    prevStateHash: text("prev_state_hash"),
    keyEpoch: bigint("key_epoch", { mode: "number" }).notNull(),
    userEncryptionKeyFingerprint: text(
      "user_encryption_key_fingerprint",
    ).notNull(),
    userEncryptionPublicKey: text("user_encryption_public_key"),
    state: jsonb("state").$type<SignedUserDeviceState>().notNull(),
    keyEnvelopes: jsonb("key_envelopes").$type<UserKeyEnvelope[]>(),
    sealedUserKeyring: jsonb("sealed_user_keyring").$type<SealedUserKeyring>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.version] }),
    uniqueIndex("user_device_states_user_state_hash_idx").on(
      table.userId,
      table.stateHash,
    ),
    check(
      "user_device_states_version_range",
      sql`${table.version} >= 1 AND ${table.version} <= 9007199254740991`,
    ),
    check(
      "user_device_states_key_epoch_range",
      sql`${table.keyEpoch} >= 1 AND ${table.keyEpoch} <= ${table.version}`,
    ),
  ],
);

/**
 * Every device a user's chain has held, projected from its states.
 *
 * Columns:
 * - `userId` / `deviceId`: The user whose chain holds the device, and the
 *   device id its states sign. Together the primary key.
 * - `signingPublicKey` / `encapsulationPublicKey`: Base64 public keys, proven
 *   against the fingerprints the adding state signs.
 * - `signingKeyFingerprint` / `encapsulationKeyFingerprint`: Hex SHA-256
 *   fingerprints of those keys, as the adding state signs them. The signing
 *   key fingerprint is unique across all users.
 * - `addedAt`: The signing time of the adding state, as signed.
 * - `addedVersion` / `removedVersion`: The device was active from the first up
 *   to, not including, the second; null while it is active.
 *
 * A signing key belongs to one device of one user, so the key alone names its
 * device.
 */
export const userDevices = pgTable(
  "user_devices",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").notNull(),
    signingPublicKey: text("signing_public_key").notNull(),
    signingKeyFingerprint: text("signing_key_fingerprint").notNull(),
    encapsulationPublicKey: text("encapsulation_public_key").notNull(),
    encapsulationKeyFingerprint: text(
      "encapsulation_key_fingerprint",
    ).notNull(),
    addedAt: text("added_at").notNull(),
    addedVersion: bigint("added_version", { mode: "number" }).notNull(),
    removedVersion: bigint("removed_version", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("user_devices_signing_key_fingerprint_idx").on(
      table.signingKeyFingerprint,
    ),
  ],
);
