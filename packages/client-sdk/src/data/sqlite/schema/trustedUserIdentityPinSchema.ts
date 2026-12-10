import {
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Durable pins for user identity bundles.
 *
 * The first validated identity accepted for a user in a configured API trust
 * domain is inserted once. Later observations must match every suite, public
 * key, and fingerprint exactly; the persistence adapter never changes those
 * columns. `firstSeenAt` records when the local trust decision was made and is
 * likewise immutable. `provenance` (`self`, `link`, or `observed`) records how
 * the pin was established; only `self` and `link` admit a user, and it only
 * rises. A table without it is an obsolete local database.
 *
 * Indexes:
 * - `(identityTrustDomain, userId)` is the primary key and scopes a user pin to
 *   the host-configured API authority that supplied it.
 * - `(identityTrustDomain, signingKeyFingerprint)` binds the reverse identity
 *   mapping durably, including across session recreation. There is no
 *   migration for a table that already violates it. Earlier builds pinned a
 *   registration's user id before the server confirmed it, so a device that
 *   ran one may hold two users on one key; deployments are greenfield, and
 *   such a device clears its local data, which recreates this table empty. A
 *   device that used an environment before a reset does the same (see
 *   docs/developer/operations/greenfield-reset.md).
 */
export const trustedUserIdentityPins = sqliteTable(
  "trusted_user_identity_pins",
  {
    /**
     * API authority the pin belongs to: its canonical URL (origin and path,
     * no trailing slash).
     */
    identityTrustDomain: text("identity_trust_domain").notNull(),
    /** Id of the pinned user. */
    userId: text("user_id").notNull(),
    /** Pin format version, always `1`; any other value reads as corrupt. */
    formatVersion: integer("format_version").notNull(),
    /** Signing algorithm of the identity, always `ML-DSA-87`. */
    signingSuite: text("signing_suite").notNull(),
    /** The user's signing public key, base64. */
    signingPublicKey: text("signing_public_key").notNull(),
    /** Hex SHA-256 of the signing public key's bytes. */
    signingKeyFingerprint: text("signing_key_fingerprint").notNull(),
    /** Key encapsulation algorithm of the identity, always `ML-KEM-1024`. */
    encapsulationSuite: text("encapsulation_suite").notNull(),
    /** The user's encapsulation public key, base64. */
    encapsulationPublicKey: text("encapsulation_public_key").notNull(),
    /** Hex SHA-256 of the encapsulation public key's bytes. */
    encapsulationKeyFingerprint: text(
      "encapsulation_key_fingerprint",
    ).notNull(),
    /** ISO-8601 time the identity was first accepted. It never changes. */
    firstSeenAt: text("first_seen_at").notNull(),
    /**
     * How the pin was established: `self` (the user's own local keys),
     * `link` (an independently exchanged identity link), or `observed` (the
     * first server answer for a user already named by signed state). It only
     * rises, from `observed` to `link` to `self`.
     */
    provenance: text("provenance", {
      enum: ["self", "link", "observed"],
    }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.identityTrustDomain, table.userId],
    }),
    uniqueIndex("trusted_user_identity_pins_domain_signing_fingerprint_idx").on(
      table.identityTrustDomain,
      table.signingKeyFingerprint,
    ),
  ],
);

/**
 * Durable anti-rollback checkpoints for verified peer (and self) user device
 * chains. Keyed by the full trusted root identity
 * `(identityTrustDomain, userId, rootSigningKeyFingerprint, rootRecoveryKeyFingerprint)`
 * so an unpinned or substituted candidate during staged admission can never
 * poison the honest identity's checkpoint, while preventing a dishonest server
 * from rolling back or equivocating on a verified chain across restarts or LRU
 * evictions. Each row may also hold the chain it pins, so a later session
 * verifies only what the chain has gained. A table without that column is an
 * obsolete local database.
 */
export const userDeviceChainCheckpoints = sqliteTable(
  "user_device_chain_checkpoints",
  {
    /**
     * API authority of the chain's user: its canonical URL (origin and path,
     * no trailing slash).
     */
    identityTrustDomain: text("identity_trust_domain").notNull(),
    /** Id of the user whose device chain was verified. */
    userId: text("user_id").notNull(),
    /**
     * Root signing key of the chain: the trusted identity's
     * `signingKeyFingerprint`, hex SHA-256.
     */
    rootSigningKeyFingerprint: text("root_signing_key_fingerprint").notNull(),
    /**
     * Root recovery key of the chain: the trusted identity's
     * `encapsulationKeyFingerprint`, hex SHA-256.
     */
    rootRecoveryKeyFingerprint: text("root_recovery_key_fingerprint").notNull(),
    /**
     * Highest chain version verified. It never decreases, and a chain served
     * below it is refused as a rollback.
     */
    version: integer("version").notNull(),
    /**
     * Hex SHA-256 state hash of the chain at `version`. A different state at
     * that version is refused as equivocation.
     */
    stateHash: text("state_hash").notNull(),
    /** ISO-8601 time the checkpoint was last written. */
    updatedAt: text("updated_at").notNull(),
    /**
     * The chain verified up to `version`, as JSON: its head state, every
     * version's state hash, every device it has held with its public keys,
     * and every key epoch's public key. A reader extends it with the links
     * past `version` instead of reading the chain again from genesis. Null
     * until a reader that verified the chain to `version` stores it. A value
     * that does not parse, or whose head does not hash to `stateHash`, is
     * ignored and replaced after a read from genesis.
     */
    verifiedProgress: text("verified_progress"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.identityTrustDomain,
        table.userId,
        table.rootSigningKeyFingerprint,
        table.rootRecoveryKeyFingerprint,
      ],
    }),
  ],
);

export const trustedUserIdentityPinTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(trustedUserIdentityPins),
    requiredColumns: ["provenance"],
  },
  {
    ...defineSqlTableSchema(userDeviceChainCheckpoints),
    requiredColumns: ["verified_progress"],
  },
];
