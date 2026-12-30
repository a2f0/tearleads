//! Canonical SQLite tables for trusted user identity pins, device enrollments, chain checkpoints, pending rotations, and security incidents.

use super::super::{TableCategory, TableDefinition, TableKind};

/// A personal-organization key rotation still owed after this install removed
/// a device: one row per identity, cleared once a rotation reaches the target.
/// A later removal only raises the target, so an older failure never lowers a
/// newer one.
///
/// Columns:
/// - `identity_trust_domain` / `user_id`: The identity the rotation is owed for.
/// - `target_key_epoch`: The key epoch the personal organization's keys must be
///   rotated to, at least.
/// - `updated_at`: When the target was last recorded.
const PENDING_PERSONAL_ORG_ROTATIONS: TableDefinition = TableDefinition {
    name: "pending_personal_org_rotations",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "pending_personal_org_rotations" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "target_key_epoch" INTEGER NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "user_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Durable local evidence that an SDK trust-boundary verification failed.
///
/// Error messages and decrypted values are deliberately excluded. Callers may
/// attach only hashes that were already part of the verified protocol object.
/// Repeated detections of the same evidence update only the occurrence count
/// and last-detected timestamp. Remote-state resets do not include this table,
/// so an API rollback cannot erase the client's record of having detected it.
///
/// Columns:
/// - `id`: `incident_v1_` and the hex SHA-256 of the incident's identity: every
///   column from `trustDomain` through `evidenceHashes`. A repeat detection
///   therefore lands on the same row.
/// - `trust_domain`: Identity trust domain of the SDK instance that recorded the incident:
///   the API's canonical URL (origin and path, no trailing slash), or null
///   when none resolved. Incidents are listed and retained per trust domain.
/// - `code`: The keying verification code that failed, or
///   `unrecognized_verification_code` when the error carried no known code.
/// - `operation`: Name of the SDK operation that detected the failure, such as
///   `session.login`, at most 128 characters.
/// - `object_kind`: Kind of object being verified: `blob`, `container`, `document`,
///   `principal`, `user`, or `unknown`.
/// - `object_id`: Id of that object, at most 256 characters, or null when none applies.
/// - `organization_id`: Organization of the object, at most 256 characters, or null.
/// - `evidence_hashes`: Canonical JSON object (keys in code-unit order) mapping a label to a
///   hash taken from the verified protocol object, such as `stateHash`; at
///   most 32 entries, and `{}` when there are none.
/// - `detected_at`: ISO-8601 time of the first equivalent detection.
/// - `last_detected_at`: ISO-8601 time of the most recent equivalent detection. Past 1,000 rows
///   in a trust domain, the row detected least recently is deleted.
/// - `occurrence_count`: Number of equivalent detections the row records, starting at 1.
const SECURITY_INCIDENTS: TableDefinition = TableDefinition {
    name: "security_incidents",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "security_incidents" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "trust_domain" TEXT,
  "code" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "object_kind" TEXT NOT NULL,
  "object_id" TEXT,
  "organization_id" TEXT,
  "evidence_hashes" TEXT NOT NULL,
  "detected_at" TEXT NOT NULL,
  "last_detected_at" TEXT NOT NULL,
  "occurrence_count" INTEGER NOT NULL DEFAULT 1
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "security_incidents_trust_last_detected_idx" ON "security_incidents" ("trust_domain", "last_detected_at")"#,
    ],
    required_columns: &[],
};

/// Durable pins for user identity bundles.
///
/// The first validated identity accepted for a user in a configured API trust
/// domain is inserted once. Later observations must match every suite, public
/// key, and fingerprint exactly; the persistence adapter never changes those
/// columns. `firstSeenAt` records when the local trust decision was made and is
/// likewise immutable. `provenance` (`self`, `link`, or `observed`) records how
/// the pin was established; only `self` and `link` admit a user, and it only
/// rises. A table without it is an obsolete local database.
///
/// Indexes:
/// - `(identityTrustDomain, userId)` is the primary key and scopes a user pin to
///   the host-configured API authority that supplied it.
/// - `(identityTrustDomain, signingKeyFingerprint)` binds the reverse identity
///   mapping durably, including across session recreation. There is no
///   migration for a table that already violates it. Earlier builds pinned a
///   registration's user id before the server confirmed it, so a device that
///   ran one may hold two users on one key; deployments are greenfield, and
///   such a device clears its local data, which recreates this table empty. A
///   device that used an environment before a reset does the same (see
///   docs/developer/operations/greenfield-reset.md).
///
/// Columns:
/// - `identity_trust_domain`: API authority the pin belongs to: its canonical URL (origin and path,
///   no trailing slash).
/// - `user_id`: Id of the pinned user.
/// - `format_version`: Pin format version, always `1`; any other value reads as corrupt.
/// - `signing_suite`: Signing algorithm of the identity, always `ML-DSA-87`.
/// - `signing_public_key`: The user's signing public key, base64.
/// - `signing_key_fingerprint`: Hex SHA-256 of the signing public key's bytes.
/// - `encapsulation_suite`: Key encapsulation algorithm of the identity, always `ML-KEM-1024`.
/// - `encapsulation_public_key`: The user's encapsulation public key, base64.
/// - `encapsulation_key_fingerprint`: Hex SHA-256 of the encapsulation public key's bytes.
/// - `first_seen_at`: ISO-8601 time the identity was first accepted. It never changes.
/// - `provenance`: How the pin was established: `self` (the user's own local keys),
///   `link` (an independently exchanged identity link), or `observed` (the
///   first server answer for a user already named by signed state). It only
///   rises, from `observed` to `link` to `self`.
///
/// Enums:
/// - `provenance`: `self`, `link`, `observed`
const TRUSTED_USER_IDENTITY_PINS: TableDefinition = TableDefinition {
    name: "trusted_user_identity_pins",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "trusted_user_identity_pins" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "format_version" INTEGER NOT NULL,
  "signing_suite" TEXT NOT NULL,
  "signing_public_key" TEXT NOT NULL,
  "signing_key_fingerprint" TEXT NOT NULL,
  "encapsulation_suite" TEXT NOT NULL,
  "encapsulation_public_key" TEXT NOT NULL,
  "encapsulation_key_fingerprint" TEXT NOT NULL,
  "first_seen_at" TEXT NOT NULL,
  "provenance" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "user_id")
)"#,
    indexes: &[
        r#"CREATE UNIQUE INDEX IF NOT EXISTS "trusted_user_identity_pins_domain_signing_fingerprint_idx" ON "trusted_user_identity_pins" ("identity_trust_domain", "signing_key_fingerprint")"#,
    ],
    required_columns: &["provenance"],
};

/// Durable anti-rollback checkpoints for verified peer (and self) user device
/// chains. Keyed by the full trusted root identity
/// `(identityTrustDomain, userId, rootSigningKeyFingerprint, rootRecoveryKeyFingerprint)`
/// so an unpinned or substituted candidate during staged admission can never
/// poison the honest identity's checkpoint, while preventing a dishonest server
/// from rolling back or equivocating on a verified chain across restarts or LRU
/// evictions. Each row may also hold the chain it pins, so a later session
/// verifies only what the chain has gained. A table without that column is an
/// obsolete local database.
///
/// Columns:
/// - `identity_trust_domain`: API authority of the chain's user: its canonical URL (origin and path,
///   no trailing slash).
/// - `user_id`: Id of the user whose device chain was verified.
/// - `root_signing_key_fingerprint`: Root signing key of the chain: the trusted identity's
///   `signingKeyFingerprint`, hex SHA-256.
/// - `root_recovery_key_fingerprint`: Root recovery key of the chain: the trusted identity's
///   `encapsulationKeyFingerprint`, hex SHA-256.
/// - `version`: Highest chain version verified. It never decreases, and a chain served
///   below it is refused as a rollback.
/// - `state_hash`: Hex SHA-256 state hash of the chain at `version`. A different state at
///   that version is refused as equivocation.
/// - `updated_at`: ISO-8601 time the checkpoint was last written.
/// - `verified_progress`: The chain verified up to `version`, as JSON: its head state, every
///   version's state hash, every device it has held with its public keys,
///   and every key epoch's public key. A reader extends it with the links
///   past `version` instead of reading the chain again from genesis. Null
///   until a reader that verified the chain to `version` stores it. A value
///   that does not parse, or whose head does not hash to `stateHash`, is
///   ignored and replaced after a read from genesis.
const USER_DEVICE_CHAIN_CHECKPOINTS: TableDefinition = TableDefinition {
    name: "user_device_chain_checkpoints",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "user_device_chain_checkpoints" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "root_signing_key_fingerprint" TEXT NOT NULL,
  "root_recovery_key_fingerprint" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  "verified_progress" TEXT,
  PRIMARY KEY ("identity_trust_domain", "user_id", "root_signing_key_fingerprint", "root_recovery_key_fingerprint")
)"#,
    indexes: &[],
    required_columns: &["verified_progress"],
};

/// This install's enrollment in a user's signed device chain (per-device keys
/// and user key epochs).
///
/// It holds the device's own private keys and the key epoch secrets it has
/// unwrapped, so it is device-local in the strict sense: the keys are random,
/// exist nowhere else, and must never leave this database. A backup neither
/// exports this table nor replaces it on restore.
///
/// `chainVersion` and `chainStateHash` are the device's checkpoint of its own
/// user's chain: a served chain that is older, or that differs at that version,
/// is refused.
///
/// Columns:
/// - `identity_trust_domain`: API authority of the enrollment: its canonical URL (origin and path,
///   no trailing slash).
/// - `user_id`: Id of the user whose device chain this install enrolls in.
/// - `status`: `pending` while the state that names this device may not have reached
///   the server, `enrolled` once the chain names it, and `removed` once the
///   chain no longer does. A removed row stays as a marker with its secrets
///   erased: deleting it would let the next sign-in enroll the install again.
/// - `device_id`: This install's device id in the chain. It never changes, except that a
///   root-authorized recovery may replace a `removed` row with a new device.
/// - `signing_public_key`: The device's signing public key, base64; empty once `removed`.
/// - `signing_private_key`: The device's signing private key, base64; empty once `removed`.
/// - `encapsulation_public_key`: The device's encapsulation public key, base64; empty once `removed`.
/// - `encapsulation_secret_key`: The device's encapsulation secret key, base64; empty once `removed`.
/// - `key_epoch_secrets`: JSON array of base64 key epoch secrets, oldest first.
/// - `chain_version`: Version of the last chain state this install verified, or 0 while a
///   `pending` device's user has no chain. It never decreases.
/// - `chain_state_hash`: Hex SHA-256 state hash of the chain at `chainVersion`, or empty when
///   `chainVersion` is 0.
/// - `updated_at`: ISO-8601 time the row was last written.
const USER_DEVICE_ENROLLMENTS: TableDefinition = TableDefinition {
    name: "user_device_enrollments",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "user_device_enrollments" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "device_id" TEXT NOT NULL,
  "signing_public_key" TEXT NOT NULL,
  "signing_private_key" TEXT NOT NULL,
  "encapsulation_public_key" TEXT NOT NULL,
  "encapsulation_secret_key" TEXT NOT NULL,
  "key_epoch_secrets" TEXT NOT NULL,
  "chain_version" INTEGER NOT NULL,
  "chain_state_hash" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "user_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Organization-scoped pins for unverified (`observed`) user identity bundles.
///
/// When a device first observes a peer user through an organization's signed
/// policy, folder share, or purge proof without holding an independently
/// verified `link` or `self` pin in `trusted_user_identity_pins`, the observed
/// keys are pinned strictly within `(identity_trust_domain, organization_id,
/// user_id)`. A compromised administrator and server in one organization can
/// therefore neither block collaboration with that user in other organizations
/// nor prevent a later verified identity link from superseding the observed pin.
///
/// Indexes:
/// - `(identityTrustDomain, organizationId, userId)` is the primary key.
/// - `(identityTrustDomain, organizationId, signingKeyFingerprint)` prevents two
///   users within the same organization from sharing one signing key.
///
/// Columns:
/// - `identity_trust_domain`: API authority the pin belongs to: its canonical URL.
/// - `organization_id`: Organization whose signed state vouched for this observed pin.
/// - `user_id`: Id of the observed user.
/// - `format_version`: Pin format version, always `1`.
/// - `signing_suite`: Signing algorithm of the identity, always `ML-DSA-87`.
/// - `signing_public_key`: The user's signing public key, base64.
/// - `signing_key_fingerprint`: Hex SHA-256 of the signing public key's bytes.
/// - `encapsulation_suite`: Key encapsulation algorithm of the identity, always `ML-KEM-1024`.
/// - `encapsulation_public_key`: The user's encapsulation public key, base64.
/// - `encapsulation_key_fingerprint`: Hex SHA-256 of the encapsulation public key's bytes.
/// - `first_seen_at`: ISO-8601 time the identity was first accepted in this organization.
const ORGANIZATION_OBSERVED_IDENTITY_PINS: TableDefinition = TableDefinition {
    name: "organization_observed_identity_pins",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_observed_identity_pins" (
  "identity_trust_domain" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "format_version" INTEGER NOT NULL,
  "signing_suite" TEXT NOT NULL,
  "signing_public_key" TEXT NOT NULL,
  "signing_key_fingerprint" TEXT NOT NULL,
  "encapsulation_suite" TEXT NOT NULL,
  "encapsulation_public_key" TEXT NOT NULL,
  "encapsulation_key_fingerprint" TEXT NOT NULL,
  "first_seen_at" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "organization_id", "user_id")
)"#,
    indexes: &[
        r#"CREATE UNIQUE INDEX IF NOT EXISTS "organization_observed_identity_pins_domain_org_signing_fp_idx" ON "organization_observed_identity_pins" ("identity_trust_domain", "organization_id", "signing_key_fingerprint")"#,
    ],
    required_columns: &[],
};

/// Device-local cache of decrypted device labels and descriptors from the
/// signed-in user's own verified `UserDeviceState` chain (`#4643` Phase 2b).
///
/// Labels and descriptors are encrypted under the user's private `epoch_secret`
/// and are never exported in `.tbu` backups (regenerated automatically from
/// `UserDeviceState` + `user_device_enrollments.key_epoch_secrets`).
///
/// Columns:
/// - `identity_trust_domain`: Canonical API origin / identity trust domain.
/// - `user_id`: Authenticated user ID owning the device chain.
/// - `device_id`: Canonical lowercase 36-character device UUID.
/// - `label`: Decrypted user-assigned device label, if set.
/// - `descriptor_json`: Decrypted canonical `UserDeviceDescriptor` JSON, if set.
/// - `updated_at`: ISO-8601 timestamp when this cache entry was refreshed.
pub(in crate::schema) const OWN_DEVICE_LABELS: TableDefinition = TableDefinition {
    name: "own_device_labels",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "own_device_labels" (
  "identity_trust_domain" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "device_id" TEXT NOT NULL,
  "label" TEXT,
  "descriptor_json" TEXT,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("identity_trust_domain", "user_id", "device_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    ORGANIZATION_OBSERVED_IDENTITY_PINS,
    OWN_DEVICE_LABELS,
    PENDING_PERSONAL_ORG_ROTATIONS,
    SECURITY_INCIDENTS,
    TRUSTED_USER_IDENTITY_PINS,
    USER_DEVICE_CHAIN_CHECKPOINTS,
    USER_DEVICE_ENROLLMENTS,
];
