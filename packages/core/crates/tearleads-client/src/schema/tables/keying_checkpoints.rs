//! Canonical SQLite tables for verified access manifest bundles and keying/purge checkpoints.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Anti-rollback pin for verified access manifests.
///
/// Records the highest access-manifest epoch this client has verified for each
/// object, so a later projection that serves an older epoch (rollback) or a
/// conflicting manifest at the same epoch (equivocation) is detected before any
/// key is unwrapped. Updated monotonically after a projection verifies cleanly.
///
/// Indexes:
/// - `(objectKind, organizationId, objectId)` is the primary key and gives one
///   pin per object.
///
/// Columns:
/// - `object_kind`: Access object kind (`container`, `document`, ...).
/// - `organization_id`: Organization boundary that owns the object.
/// - `object_id`: Stable object id.
/// - `epoch`: Highest verified manifest epoch.
/// - `manifest_hash`: Manifest hash pinned at that epoch.
/// - `updated_at`: Local timestamp for the pin.
const ACCESS_MANIFEST_CHECKPOINTS: TableDefinition = TableDefinition {
    name: "access_manifest_checkpoints",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "access_manifest_checkpoints" (
  "object_kind" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "object_id" TEXT NOT NULL,
  "epoch" INTEGER NOT NULL,
  "manifest_hash" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("object_kind", "organization_id", "object_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Durable terminal pins for documents whose signed purge proof was verified.
/// These survive remote-state resets so a dishonest API cannot later replay the
/// pre-purge writer projection and resurrect locally deleted content.
///
/// Columns:
/// - `document_id`: Purged document id. A later pin for it with a different
///   organization or hash is rejected as equivocation.
/// - `organization_id`: Organization of the purged document's manifest.
/// - `document_manifest_hash`: Hex SHA-256 hash of the document manifest head
///   the signed purge event binds.
/// - `purge_event_hash`: Hex SHA-256 hash of the verified purge event.
/// - `updated_at`: ISO-8601 time the pin was first stored; repeating the same
///   pin leaves it unchanged.
const DOCUMENT_PURGE_CHECKPOINTS: TableDefinition = TableDefinition {
    name: "document_purge_checkpoints",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_purge_checkpoints" (
  "document_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "document_manifest_hash" TEXT NOT NULL,
  "purge_event_hash" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

/// How far a restored file says that the server had got with an object, further than
/// this device has verified itself. Anybody can have written a file, so a row here
/// refuses nothing. It is compared with the next state that this device verifies, and
/// goes once that confirms or contradicts it. A contradiction is recorded as one
/// security incident. A restore replaces all rows, and no backup contains them.
///
/// Columns:
/// - `object_kind`: `container`, `document` or `blob`, or `group` or `organization`
///   for a principal's policy.
/// - `object_id`: Id of the object or principal.
/// - `organization_id`: Organization that the file places it in.
/// - `position`: Manifest epoch or policy version that the file names.
/// - `hash`: Hex SHA-256 hash of the state that the file names for it.
const RESTORED_CHECKPOINTS: TableDefinition = TableDefinition {
    name: "restored_checkpoints",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "restored_checkpoints" (
  "object_kind" TEXT NOT NULL,
  "object_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  "hash" TEXT NOT NULL,
  PRIMARY KEY ("object_kind", "object_id", "organization_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Access-manifest bundles this device verified inside a writer projection,
/// keyed by manifest hash. A later projection read cites them so the API can
/// omit their bytes; the client refills each omission from this row and
/// verifies the rebuilt projection from scratch. Rows are neither trust nor
/// checkpoint state: a missing, evicted, or damaged row only costs bytes.
///
/// Container KEK levels share the table as typed rows (`objectKind`
/// `container-kek-level`), keyed by `computeContainerKekLevelDigest`, the
/// domain-separated hash of their canonical wire bytes.
///
/// Columns:
/// - `manifest_hash`: Citation key: the stored bundle's `manifestHash`, or a
///   level row's digest.
/// - `organization_id` / `object_kind` / `object_id` / `epoch`: The verified
///   manifest's object (or the level's container and key epoch), used to cite
///   the lineage relevant to a request.
/// - `bundle_json`: The exact verified bundle as JSON.
/// - `bundle_digest`: SHA-256 hex of `bundleJson` (for a level row, its
///   citation digest); a mismatch drops the row.
/// - `verified_at`: Latest local verification time; oldest rows evict first.
const VERIFIED_ACCESS_MANIFEST_BUNDLES: TableDefinition = TableDefinition {
    name: "verified_access_manifest_bundles",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "verified_access_manifest_bundles" (
  "manifest_hash" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "object_kind" TEXT NOT NULL,
  "object_id" TEXT NOT NULL,
  "epoch" INTEGER NOT NULL,
  "bundle_json" TEXT NOT NULL,
  "bundle_digest" TEXT NOT NULL,
  "verified_at" TEXT NOT NULL
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "verified_access_manifest_bundles_object_idx" ON "verified_access_manifest_bundles" ("object_kind", "object_id", "epoch" desc)"#,
        // Eviction order: oldest verification first, hash as the tiebreak.
        r#"CREATE INDEX IF NOT EXISTS "verified_access_manifest_bundles_eviction_idx" ON "verified_access_manifest_bundles" ("verified_at", "manifest_hash")"#,
        // Recent citations: an organization's newest verifications first.
        r#"CREATE INDEX IF NOT EXISTS "verified_access_manifest_bundles_organization_recent_idx" ON "verified_access_manifest_bundles" ("organization_id", "verified_at" desc, "manifest_hash")"#,
    ],
    required_columns: &[],
};

/// Durable per-log anti-rollback and freshness pins for the keying transparency
/// log (`#3771`).
///
/// Tracks the highest verified seen checkpoint, the highest verified
/// witness-cosigned checkpoint, and the bounded ordered queue (cap 64) of
/// unwitnessed `(treeSize, firstSeenUnixSeconds)` observations for each pinned
/// `log_id`. Survives remote-state resets and merges as a verified security
/// anchor across `.tbu` v19 backup restores (local rows stay intact; any
/// equal-`treeSize` `logRoot` or `mapRoot` conflict refuses restore).
///
/// Columns:
/// - `log_id`: Schema-less C2SP log origin (`transparency.tearleads.com/v1/...`),
///   primary key giving one dual pin per pinned log or org shard.
/// - `latest_seen_checkpoint_json`: Canonical JSON `SignedTransparencyCheckpoint`
///   of the highest log-signed checkpoint verified by this device.
/// - `latest_witnessed_checkpoint_json`: Nullable canonical JSON
///   `SignedTransparencyCheckpoint` of the highest witness-quorum-verified
///   checkpoint (`treeSize <= latest_seen`, equal-size roots matching).
/// - `unwitnessed_checkpoints_json`: Canonical JSON array (cap 64, strictly
///   ascending `treeSize`) of `{ firstSeenUnixSeconds, treeSize }` entries
///   between `latest_witnessed` and `latest_seen`.
/// - `updated_at`: Canonical UTC ISO-8601 timestamp when the pin last changed.
pub(in crate::schema) const TRANSPARENCY_LOG_PINS: TableDefinition = TableDefinition {
    name: "transparency_log_pins",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "transparency_log_pins" (
  "log_id" TEXT NOT NULL PRIMARY KEY,
  "latest_seen_checkpoint_json" TEXT NOT NULL,
  "latest_witnessed_checkpoint_json" TEXT,
  "unwitnessed_checkpoints_json" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    ACCESS_MANIFEST_CHECKPOINTS,
    DOCUMENT_PURGE_CHECKPOINTS,
    RESTORED_CHECKPOINTS,
    TRANSPARENCY_LOG_PINS,
    VERIFIED_ACCESS_MANIFEST_BUNDLES,
];
