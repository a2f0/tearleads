//! Canonical SQLite tables for principal policies, history evidence, retention/staging, mutation journals, keying checkpoints, and verified manifest bundles.

use super::{TableCategory, TableDefinition, TableKind};

pub(super) const PRINCIPAL_AND_KEYING_TABLES: &[TableDefinition] = &[
    TableDefinition {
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
    },
    TableDefinition {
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
    },
    TableDefinition {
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
    },
    TableDefinition {
        name: "principal_history_entries",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_entries" (
  "scope_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "leaf_hash" TEXT NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "entry_json" TEXT NOT NULL,
  PRIMARY KEY ("scope_id", "leaf_hash")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "principal_history_entries_organization_idx" ON "principal_history_entries" ("organization_id")"#,
            r#"CREATE INDEX IF NOT EXISTS "principal_history_entries_state_hash_idx" ON "principal_history_entries" (json_extract(CASE WHEN json_valid("entry_json") THEN "entry_json" END, '$.state.stateHash'))"#,
        ],
        required_columns: &["identity_bundle_format"],
    },
    TableDefinition {
        name: "principal_history_nodes",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_nodes" (
  "scope_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "hash" TEXT NOT NULL,
  "reference_count" INTEGER NOT NULL,
  "managed" INTEGER NOT NULL,
  "left_hash" TEXT,
  "right_hash" TEXT,
  PRIMARY KEY ("scope_id", "hash")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "principal_history_nodes_reclaim_idx" ON "principal_history_nodes" ("scope_id", "organization_id", "managed", "reference_count", "hash")"#,
            r#"CREATE INDEX IF NOT EXISTS "principal_history_nodes_organization_idx" ON "principal_history_nodes" ("organization_id")"#,
        ],
        required_columns: &["reference_count"],
    },
    TableDefinition {
        name: "principal_history_prefixes",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_prefixes" (
  "scope_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "head_json" TEXT NOT NULL,
  "current_json" TEXT NOT NULL,
  "progress" TEXT NOT NULL,
  "root_hash" TEXT
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "principal_history_prefixes_key_fingerprint_idx" ON "principal_history_prefixes" (json_extract(CASE WHEN json_valid("current_json") THEN "current_json" END, '$.currentState.keyFingerprint'), "version" desc)"#,
            r#"CREATE INDEX IF NOT EXISTS "principal_history_prefixes_organization_idx" ON "principal_history_prefixes" ("organization_id")"#,
        ],
        required_columns: &["current_json", "root_hash", "identity_bundle_format"],
    },
    TableDefinition {
        name: "principal_history_stages",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_stages" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "scope_id" TEXT NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "current_json" TEXT NOT NULL,
  "after_version" INTEGER NOT NULL,
  "complete" INTEGER NOT NULL,
  "touched_at" INTEGER NOT NULL,
  "progress" TEXT NOT NULL,
  "root_hash" TEXT
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_key_fingerprint_idx" ON "principal_history_stages" (json_extract(CASE WHEN json_valid("current_json") THEN "current_json" END, '$.currentState.keyFingerprint'), "complete", "after_version" desc)"#,
            r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_organization_idx" ON "principal_history_stages" ("organization_id")"#,
            r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_scope_idx" ON "principal_history_stages" ("scope_id", "organization_id", "complete", "after_version" desc, "touched_at" desc, "id")"#,
            r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_incomplete_idx" ON "principal_history_stages" ("scope_id", "organization_id", "complete", "touched_at" desc, "id")"#,
        ],
        required_columns: &[
            "scope_id",
            "touched_at",
            "root_hash",
            "identity_bundle_format",
        ],
    },
    TableDefinition {
        name: "principal_key_envelope_archive",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_key_envelope_archive" (
  "organization_id" TEXT NOT NULL,
  "principal_type" TEXT NOT NULL,
  "principal_id" TEXT NOT NULL,
  "key_fingerprint" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "envelopes_json" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "principal_type", "principal_id", "key_fingerprint")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "principal_key_envelope_archive_fingerprint_idx" ON "principal_key_envelope_archive" ("key_fingerprint", "version")"#,
        ],
        required_columns: &[],
    },
    TableDefinition {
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
    },
    TableDefinition {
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
    },
    TableDefinition {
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
    },
    TableDefinition {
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
    },
    TableDefinition {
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
            r#"CREATE INDEX IF NOT EXISTS "verified_access_manifest_bundles_eviction_idx" ON "verified_access_manifest_bundles" ("verified_at", "manifest_hash")"#,
            r#"CREATE INDEX IF NOT EXISTS "verified_access_manifest_bundles_organization_recent_idx" ON "verified_access_manifest_bundles" ("organization_id", "verified_at" desc, "manifest_hash")"#,
        ],
        required_columns: &[],
    },
];
