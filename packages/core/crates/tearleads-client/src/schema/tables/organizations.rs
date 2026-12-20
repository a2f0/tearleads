//! Canonical SQLite tables for organization founders, key looks, provisioning attempts, data usage snapshots, and sync pauses.

use super::super::{TableCategory, TableDefinition, TableKind};

/// One server-computed usage snapshot per organization requester. The
/// per-category document breakdown is the response's own array, stored as
/// JSON in canonical category order in `categoryBreakdownJson` and re-validated
/// against the response schema on every read; a row that fails is purged.
///
/// Columns:
/// - `organization_id`: Organization the usage figures describe.
/// - `requester_user_id`: Local user whose usage request returned this snapshot.
/// - `projection_version`: Snapshot layout version, `ORGANIZATION_DATA_USAGE_PROJECTION_VERSION`
///   when written. A row with any other value is purged on read.
/// - `blob_count`: Number of distinct blobs stored for the organization.
/// - `blob_byte_length`: Total byte length of those blobs' encrypted objects.
/// - `document_byte_length`: Total byte length of the organization's stored document updates.
/// - `document_count`: Number of distinct documents with stored updates.
/// - `document_update_count`: Number of stored document updates across those documents.
/// - `total_byte_length`: `documentByteLength` plus `blobByteLength`.
/// - `category_breakdown_json`: JSON array with one `{ byteLength, category, documentCount,
///   updateCount }` entry per document category (`containerMetadata`,
///   `rosterProfiles`, `organizationMetadata`, `user`), in that order. The
///   entries sum to the document totals.
/// - `refreshed_at`: ISO-8601 time this device stored the snapshot.
const ORGANIZATION_DATA_USAGE_SNAPSHOTS: TableDefinition = TableDefinition {
    name: "organization_data_usage_snapshots",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_data_usage_snapshots" (
  "organization_id" TEXT NOT NULL,
  "requester_user_id" TEXT NOT NULL,
  "projection_version" INTEGER NOT NULL,
  "blob_count" INTEGER NOT NULL,
  "blob_byte_length" INTEGER NOT NULL,
  "document_byte_length" INTEGER NOT NULL,
  "document_count" INTEGER NOT NULL,
  "document_update_count" INTEGER NOT NULL,
  "total_byte_length" INTEGER NOT NULL,
  "category_breakdown_json" TEXT NOT NULL,
  "refreshed_at" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "requester_user_id")
)"#,
    indexes: &[],
    required_columns: &["category_breakdown_json"],
};

/// The last finished look at the member keys of one organization: one row per
/// organization and administrator who used this install.
///
/// Finding out that a member has a new key costs a request per member, so an
/// install looks once a day, or when one of these columns says that something
/// has changed.
///
/// Columns:
/// - `organization_id`: Organization that was looked at.
/// - `user_id`: Local user whose install looked.
/// - `looked_at_ms`: When the look finished, in milliseconds since the Unix epoch.
/// - `feed_cursor`: Cursor of the organization's read model at that time.
/// - `reasons_json`: JSON array of what the install knew without a request and could act
///   on: `{userId}:{keyEpoch}` for a member's key that is newer than the one a group is
///   wrapped for, and `{userId}:verified` for a refused member whom it had verified
///   itself. A reason in it gives no reason to look again.
/// - `refusals_json`: JSON array of `{groupId, userId, reason}`: the groups that kept their
///   keys, and the member whose keys were refused, if it is about one.
/// - `refused_times`: How many looks in a row ended with a refusal. Each one doubles the
///   wait for the next.
const ORGANIZATION_KEY_LOOKS: TableDefinition = TableDefinition {
    name: "organization_key_looks",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_key_looks" (
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "looked_at_ms" INTEGER NOT NULL,
  "feed_cursor" TEXT NOT NULL,
  "reasons_json" TEXT NOT NULL,
  "refusals_json" TEXT NOT NULL,
  "refused_times" INTEGER NOT NULL,
  PRIMARY KEY ("organization_id", "user_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Immutable authority for a personal organization's signed replacement.
///
/// Columns:
/// - `organization_id`: The personal organization, as named by its genesis policy state.
/// - `user_id`: User who signed the organization's genesis state: its founder.
/// - `signing_key_fingerprint`: Hex SHA-256 fingerprint of the founder's root signing key. For a
///   device-signed genesis it comes from the founder's root identity, not the
///   signing device's key.
/// - `genesis_state_hash`: Hex SHA-256 state hash of the organization's version 1 policy state.
const ORGANIZATION_FOUNDERS: TableDefinition = TableDefinition {
    name: "organization_founders",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_founders" (
  "organization_id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "signing_key_fingerprint" TEXT NOT NULL,
  "genesis_state_hash" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Durable client-side provisioning handoff, keyed by the replacement source,
/// native-restore scope, or (for ordinary creates) the generated organization
/// id.
///
/// The replacement request is intentionally retained until both remote
/// provisioning and the organization-scoped local reset commit. A lost HTTP
/// response or a failed local reset can therefore replay the exact signed
/// artifacts instead of minting an incompatible second organization. Ordinary
/// creates retain a user-and-input-scoped intent only until the local bootstrap
/// commits, allowing a subsequent deliberate create with identical inputs.
/// Greenfield storage: prechange attempts are not migrated.
///
/// Columns:
/// - `replaced_organization_id`: Attempt key: the id of the organization being replaced,
///   `native-subscription-restore:<userId>` for a native subscription
///   restore, or the new organization's own id for an ordinary create.
/// - `user_id`: User who started the attempt; another user's attempt is refused.
/// - `organization_id`: Id of the organization the attempt provisions.
/// - `root_container_id`: Id of the new organization's root container.
/// - `identity_bundle_format`: Principal identity format of the stored artifacts. Rows keep the
///   default `1`; a backup restore refuses any other value as obsolete.
/// - `serialized_artifacts`: JSON of the provisioning artifacts: the signed initial groups,
///   organization policy, and root container, the replacement
///   authorization or null, and the container and document bootstraps
///   with their keys. Byte fields are encoded as
///   `{ "__tearleadsProvisioningBytes": "<base64>" }`.
/// - `creation_intent`: Canonical JSON of an ordinary create's inputs: the user id, base64
///   signing and encapsulation public keys, organization profile name,
///   roster nickname, and provisioned system containers. Unique per user,
///   so a retried identical create reuses this attempt. Null for
///   replacements and native subscription restores.
/// - `created_at`: ISO-8601 time the attempt was first stored.
const ORGANIZATION_PROVISIONING_ATTEMPTS: TableDefinition = TableDefinition {
    name: "organization_provisioning_attempts",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_provisioning_attempts" (
  "replaced_organization_id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "root_container_id" TEXT NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "serialized_artifacts" TEXT NOT NULL,
  "creation_intent" TEXT,
  "created_at" TEXT NOT NULL
)"#,
    indexes: &[
        r#"CREATE UNIQUE INDEX IF NOT EXISTS "organization_provisioning_creation_intent_idx" ON "organization_provisioning_attempts" ("user_id", "creation_intent")"#,
    ],
    required_columns: &["creation_intent", "identity_bundle_format"],
};

/// Organizations whose content sync this user has paused on this device.
///
/// The device's own record of the user's choice, which the server also keeps on
/// their roster entry and sends with their membership list, so a device that
/// starts offline still honors it. It is never an access or keying input: a
/// paused organization keeps its grants, keys, and local copy; the device only
/// stops sending and fetching its content until the user resumes.
///
/// Columns:
/// - `organization_id`: Organization whose content sync is paused; resuming deletes the row.
const ORGANIZATION_SYNC_PAUSES: TableDefinition = TableDefinition {
    name: "organization_sync_pauses",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_sync_pauses" (
  "organization_id" TEXT NOT NULL PRIMARY KEY
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Organizations resumed from a local sync pause that still owe one completed
/// full-tree remote container crawl so watermarks advanced while paused cannot
/// hide containers created or moved during the pause. Keyed by a per-resume
/// nonce so a crawl that started before a newer pause/resume cycle cannot clear
/// the newer cycle's owed reset.
///
/// Columns:
/// - `organization_id`: Resumed organization that still owes the full-tree crawl.
/// - `resume_nonce`: Random UUID minted when sync resumed. A finished crawl deletes the
///   row only while this still matches the nonce it started under.
const ORGANIZATION_SYNC_RESUME_RESETS: TableDefinition = TableDefinition {
    name: "organization_sync_resume_resets",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_sync_resume_resets" (
  "organization_id" TEXT NOT NULL PRIMARY KEY,
  "resume_nonce" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    ORGANIZATION_DATA_USAGE_SNAPSHOTS,
    ORGANIZATION_FOUNDERS,
    ORGANIZATION_KEY_LOOKS,
    ORGANIZATION_PROVISIONING_ATTEMPTS,
    ORGANIZATION_SYNC_PAUSES,
    ORGANIZATION_SYNC_RESUME_RESETS,
];
