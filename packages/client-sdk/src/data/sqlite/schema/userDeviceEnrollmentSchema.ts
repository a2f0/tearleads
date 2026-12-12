import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * This install's enrollment in a user's signed device chain (per-device keys
 * and user key epochs).
 *
 * It holds the device's own private keys and the key epoch secrets it has
 * unwrapped, so it is device-local in the strict sense: the keys are random,
 * exist nowhere else, and must never leave this database. A backup neither
 * exports this table nor replaces it on restore.
 *
 * `chainVersion` and `chainStateHash` are the device's checkpoint of its own
 * user's chain: a served chain that is older, or that differs at that version,
 * is refused.
 */
export const userDeviceEnrollments = sqliteTable(
  "user_device_enrollments",
  {
    /**
     * API authority of the enrollment: its canonical URL (origin and path,
     * no trailing slash).
     */
    identityTrustDomain: text("identity_trust_domain").notNull(),
    /** Id of the user whose device chain this install enrolls in. */
    userId: text("user_id").notNull(),
    /**
     * `pending` while the state that names this device may not have reached
     * the server, `enrolled` once the chain names it, and `removed` once the
     * chain no longer does. A removed row stays as a marker with its secrets
     * erased: deleting it would let the next sign-in enroll the install again.
     */
    status: text("status").notNull(),
    /**
     * This install's device id in the chain. It never changes, except that a
     * root-authorized recovery may replace a `removed` row with a new device.
     */
    deviceId: text("device_id").notNull(),
    /** The device's signing public key, base64; empty once `removed`. */
    signingPublicKey: text("signing_public_key").notNull(),
    /** The device's signing private key, base64; empty once `removed`. */
    signingPrivateKey: text("signing_private_key").notNull(),
    /** The device's encapsulation public key, base64; empty once `removed`. */
    encapsulationPublicKey: text("encapsulation_public_key").notNull(),
    /** The device's encapsulation secret key, base64; empty once `removed`. */
    encapsulationSecretKey: text("encapsulation_secret_key").notNull(),
    /** JSON array of base64 key epoch secrets, oldest first. */
    keyEpochSecrets: text("key_epoch_secrets").notNull(),
    /**
     * Version of the last chain state this install verified, or 0 while a
     * `pending` device's user has no chain. It never decreases.
     */
    chainVersion: integer("chain_version").notNull(),
    /**
     * Hex SHA-256 state hash of the chain at `chainVersion`, or empty when
     * `chainVersion` is 0.
     */
    chainStateHash: text("chain_state_hash").notNull(),
    /** ISO-8601 time the row was last written. */
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.identityTrustDomain, table.userId] }),
  ],
);

/**
 * A personal-organization key rotation still owed after this install removed
 * a device: one row per identity, cleared once a rotation reaches the target.
 * A later removal only raises the target, so an older failure never lowers a
 * newer one.
 *
 * Columns:
 * - `identityTrustDomain`, `userId`: The identity the rotation is owed for.
 * - `targetKeyEpoch`: The key epoch the personal organization's keys must be
 *   rotated to, at least.
 * - `updatedAt`: When the target was last recorded.
 */
export const pendingPersonalOrgRotations = sqliteTable(
  "pending_personal_org_rotations",
  {
    identityTrustDomain: text("identity_trust_domain").notNull(),
    userId: text("user_id").notNull(),
    targetKeyEpoch: integer("target_key_epoch").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.identityTrustDomain, table.userId] }),
  ],
);

/**
 * Tables a backup must neither export nor replace: see the backup database
 * reader. A table that holds this install's own secrets, or describes a cache
 * kept outside the backed-up blob namespace (such as thumbnails), is listed
 * here.
 */
export const DEVICE_LOCAL_TABLE_NAMES: ReadonlySet<string> = new Set([
  "blob_thumbnails",
  "local_sync_notices",
  "pending_personal_org_rotations",
  "user_device_chain_checkpoints",
  "user_device_enrollments",
]);

export const userDeviceEnrollmentTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(userDeviceEnrollments),
  defineSqlTableSchema(pendingPersonalOrgRotations),
];
