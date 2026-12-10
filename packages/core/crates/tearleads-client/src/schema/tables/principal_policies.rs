//! Canonical SQLite tables for principal policy bundles, checkpoints, grant retirements, and mutation journals.

use super::super::{TableCategory, TableDefinition, TableKind};

/// A local expectation acknowledged with a policy rotation, not a signed
/// deletion proof. Historical evidence is retained; current resurrection fails.
///
/// Columns:
/// - `organization_id`: Organization the retired container belongs to.
/// - `container_id`: Container whose grant the rotation retired. A later access-manifest pin
///   for this container is refused as equivocation.
/// - `principal_id`: Id of the managed principal whose policy rotation retired the grant.
/// - `policy_state_hash`: Hex SHA-256 state hash of the acknowledged policy that retired the
///   grant.
const PRINCIPAL_GRANT_RETIREMENTS: TableDefinition = TableDefinition {
    name: "principal_grant_retirements",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_grant_retirements" (
  "organization_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "principal_id" TEXT NOT NULL,
  "policy_state_hash" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "container_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Authored work survives cache resets and remains until its outcome is known.
///
/// Columns:
/// - `scope_id`: Base64 SHA-256 of the domain-tagged journal scope: identity trust
///   domain, organization, user, signing key fingerprint, and the device
///   signer when present. At most one unresolved mutation per scope.
/// - `organization_id`: Organization the mutation targets; must match the opening scope.
/// - `identity_bundle_format`: Format of the principal identity data in this row. Always `1`;
///   restoring a backup row with any other value is refused.
/// - `serialized_request`: Canonical JSON of the authored mutation: its complete wire body.
/// - `signature`: Base64 ML-DSA-87 signature by the user's identity signing key over the
///   scope and `serializedRequest`, checked before the request is parsed.
const PRINCIPAL_MUTATION_JOURNAL: TableDefinition = TableDefinition {
    name: "principal_mutation_journal",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_mutation_journal" (
  "scope_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "serialized_request" TEXT NOT NULL,
  "signature" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &["identity_bundle_format"],
};

/// Exact policy states mapped to every retained bundle chain that contains
/// them.
///
/// Columns:
/// - `principal_type`: Managed principal kind: `group` or `organization`.
/// - `principal_id`: Managed principal id.
/// - `version`: Policy version of the referenced state.
/// - `state_hash`: Hex SHA-256 state hash of the referenced state.
/// - `key_epoch`: Principal key epoch of the referenced state.
/// - `key_fingerprint`: Hex SHA-256 fingerprint of the principal key at that state.
/// - `bundle_version`: Version of the head of the retained bundle that contains the state.
/// - `bundle_state_hash`: State hash of that bundle head. A state indexed under two different
///   heads at one bundle version is rejected as equivocation.
const PRINCIPAL_POLICY_BUNDLE_REFERENCES: TableDefinition = TableDefinition {
    name: "principal_policy_bundle_references",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_policy_bundle_references" (
  "principal_type" TEXT NOT NULL,
  "principal_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "key_epoch" INTEGER NOT NULL,
  "key_fingerprint" TEXT NOT NULL,
  "bundle_version" INTEGER NOT NULL,
  "bundle_state_hash" TEXT NOT NULL,
  PRIMARY KEY ("principal_type", "principal_id", "version", "state_hash", "key_epoch", "key_fingerprint", "bundle_state_hash")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Every verified policy bundle kept per managed principal: the one current
/// head, and older bundles retained for exact-reference verification and epoch
/// key unwrapping. Promotion flips `isCurrent` instead of copying bundles.
///
/// Columns:
/// - `principal_type`: Managed principal kind: `group` or `organization`.
/// - `principal_id`: Managed principal id.
/// - `state_hash`: Hex SHA-256 state hash of the bundle's head state.
/// - `is_current`: Whether the bundle is the principal's current head; at most one row
///   per principal is current, and older bundles stay as retained rows.
/// - `identity_bundle_format`: Format of the principal identity data in this row. Always `1`;
///   restoring a backup row with any other value is refused.
/// - `current_state_json`: JSON of the head's signed policy state, including `version`,
///   `keyEpoch`, `keyFingerprint`, `stateHash`, and `signature`. The
///   key-fingerprint index reads `$.keyFingerprint`.
/// - `current_payload_json`: JSON of the head's encrypted payload, `{ ciphertext }`, which readers
///   check against the state's signed `payloadCiphertextHash`.
/// - `current_projection_json`: JSON array of the head's members: `userId`, `role` (`member` or
///   `admin`), and `identityBundleFingerprint`.
/// - `current_grants_json`: JSON array of the head's container grants: `containerId` and
///   `accessLevel` (`read`, `write`, or `admin`).
/// - `current_member_envelopes_json`: JSON of the head's member envelopes: the principal secret key wrapped
///   to each member key for the head's key epoch.
/// - `previous_states_json`: JSON array of earlier state chain entries stored with the bundle, each
///   with `state`, `projection`, and `grants`; may be empty.
/// - `updated_at`: ISO-8601 time the bundle was stored or last made current. Key
///   candidate lookups take the newest by it.
const PRINCIPAL_POLICY_BUNDLES: TableDefinition = TableDefinition {
    name: "principal_policy_bundles",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_policy_bundles" (
  "principal_type" TEXT NOT NULL,
  "principal_id" TEXT NOT NULL,
  "state_hash" TEXT NOT NULL,
  "is_current" INTEGER NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "current_state_json" TEXT NOT NULL,
  "current_payload_json" TEXT NOT NULL,
  "current_projection_json" TEXT NOT NULL,
  "current_grants_json" TEXT NOT NULL,
  "current_member_envelopes_json" TEXT NOT NULL,
  "previous_states_json" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("principal_type", "principal_id", "state_hash")
)"#,
    indexes: &[
        r#"CREATE UNIQUE INDEX IF NOT EXISTS "principal_policy_bundles_current_idx" ON "principal_policy_bundles" ("principal_type", "principal_id") WHERE "is_current" = 1"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_policy_bundles_key_fingerprint_idx" ON "principal_policy_bundles" (json_extract(CASE WHEN json_valid("current_state_json") THEN "current_state_json" END, '$.keyFingerprint'), "is_current", "updated_at" desc)"#,
    ],
    required_columns: &["identity_bundle_format"],
};

/// Durable organization ownership for every managed-principal cache, and its
/// monotonic anti-rollback pin. Policy caching records the owner before any
/// pin, so a row with a null version, state hash, and update time is owned but
/// not pinned; the pin readers treat it as no checkpoint.
///
/// Columns:
/// - `principal_type`: Managed principal kind: `group` or `organization`.
/// - `principal_id`: Managed principal id.
/// - `organization_id`: Organization that owns the principal's cache; an organization principal
///   owns itself. Writes from another organization are refused.
/// - `version`: Pinned head version. It only advances; null when not pinned.
/// - `state_hash`: Hex SHA-256 state hash pinned at `version`; a different hash at the
///   same version is refused. Null when not pinned.
/// - `updated_at`: ISO-8601 time the pin was last written; null when not pinned. A
///   checkpoint advance that finds the pin unchanged does not write it.
const PRINCIPAL_POLICY_CHECKPOINTS: TableDefinition = TableDefinition {
    name: "principal_policy_checkpoints",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_policy_checkpoints" (
  "principal_type" TEXT NOT NULL,
  "principal_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "version" INTEGER,
  "state_hash" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("principal_type", "principal_id")
)"#,
    indexes: &[],
    required_columns: &["organization_id"],
};

pub(super) const TABLES: &[TableDefinition] = &[
    PRINCIPAL_GRANT_RETIREMENTS,
    PRINCIPAL_MUTATION_JOURNAL,
    PRINCIPAL_POLICY_BUNDLE_REFERENCES,
    PRINCIPAL_POLICY_BUNDLES,
    PRINCIPAL_POLICY_CHECKPOINTS,
];
