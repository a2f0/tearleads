//! Canonical SQLite tables for containers, container search, sync watermarks, local intents, and sync notices.

use super::{TableCategory, TableDefinition, TableKind};

pub(super) const CONTAINER_TABLES: &[TableDefinition] = &[
    TableDefinition {
        name: "container_document_tombstone_holds",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "container_document_tombstone_holds" (
  "document_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "tombstoned_at" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "hidden" INTEGER NOT NULL DEFAULT 1,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("document_id", "container_id")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "container_document_tombstone_holds_container_idx" ON "container_document_tombstone_holds" ("container_id", "document_id")"#,
        ],
        required_columns: &["hidden"],
    },
    TableDefinition {
        name: "container_hydration_tombstones",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "container_hydration_tombstones" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "cleared" INTEGER NOT NULL DEFAULT 0,
  "reason" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL
)"#,
        indexes: &[],
        required_columns: &["cleared"],
    },
    TableDefinition {
        name: "container_metadata_revalidations",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "container_metadata_revalidations" (
  "document_id" TEXT NOT NULL PRIMARY KEY,
  "advertised_update_count" INTEGER NOT NULL,
  "revision" TEXT NOT NULL,
  "requested_at" TEXT NOT NULL
)"#,
        indexes: &[],
        required_columns: &["advertised_update_count"],
    },
    TableDefinition {
        name: "container_search_content",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "container_search_content" (
  "search_rowid" INTEGER PRIMARY KEY,
  "container_id" TEXT NOT NULL UNIQUE,
  "source_name" TEXT NOT NULL DEFAULT '',
  "name" TEXT NOT NULL DEFAULT '',
  "type_text" TEXT NOT NULL DEFAULT ''
)"#,
        indexes: &[],
        required_columns: &["type_text"],
    },
    TableDefinition {
        name: "container_search_fts_trigram",
        kind: TableKind::Virtual,
        category: TableCategory::Fts5Virtual,
        create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_trigram" USING fts5(
  name,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "container_search_fts_word",
        kind: TableKind::Virtual,
        category: TableCategory::Fts5Virtual,
        create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_word" USING fts5(
  name,
  type_text,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "container_sync_watermarks",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "container_sync_watermarks" (
  "lane_kind" TEXT NOT NULL,
  "lane_id" TEXT NOT NULL,
  "watermark_updated_at" TEXT,
  "watermark_id" TEXT,
  "cursor_format" INTEGER NOT NULL DEFAULT 1,
  "updated_at" TEXT,
  "checked_at" TEXT,
  PRIMARY KEY ("lane_kind", "lane_id")
)"#,
        indexes: &[],
        required_columns: &["checked_at", "cursor_format"],
    },
    TableDefinition {
        name: "containers",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "containers" (
  "id" TEXT PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "parent_id" TEXT,
  "metadata_document_id" TEXT,
  "system_slot" TEXT,
  "display_name" TEXT,
  "icon" TEXT,
  "effective_access_level" TEXT NOT NULL DEFAULT 'read',
  "root_lane_member" INTEGER NOT NULL DEFAULT 0,
  "local_created_at" TEXT NOT NULL,
  "local_updated_at" TEXT NOT NULL,
  "server_created_at" TEXT,
  "server_updated_at" TEXT
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "containers_parent_idx" ON "containers" ("parent_id") WHERE "parent_id" IS NOT NULL"#,
            r#"CREATE INDEX IF NOT EXISTS "containers_metadata_document_idx" ON "containers" ("metadata_document_id") WHERE "metadata_document_id" IS NOT NULL"#,
        ],
        required_columns: &["display_name", "icon", "root_lane_member"],
    },
    TableDefinition {
        name: "document_lane_revalidations",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_lane_revalidations" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "revision" TEXT NOT NULL,
  "requested_at" TEXT NOT NULL
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "dormant_container_metadata",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "dormant_container_metadata" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "retained_at" TEXT NOT NULL
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "dormant_container_metadata_organization_idx" ON "dormant_container_metadata" ("organization_id", "container_id")"#,
        ],
        required_columns: &[],
    },
    TableDefinition {
        name: "dormant_metadata_sweep_requests",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "dormant_metadata_sweep_requests" (
  "organization_id" TEXT NOT NULL,
  "requester_user_id" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "last_attempted_at" TEXT,
  "requested_at" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "requester_user_id")
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "local_intents",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "local_intents" (
  "id" TEXT PRIMARY KEY,
  "lane" TEXT NOT NULL,
  "intent_type" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "local_id" TEXT,
  "target_container_id" TEXT NOT NULL,
  "source_container_id" TEXT,
  "replace_linked_containers" INTEGER NOT NULL DEFAULT 0,
  "remote_container_id" TEXT,
  "remote_metadata_document_id" TEXT,
  "remote_metadata_access_state_hash" TEXT,
  "sync_status" TEXT NOT NULL,
  "hold_kind" TEXT,
  "hold_since" TEXT,
  "failure_code" TEXT,
  "last_error" TEXT,
  "last_attempted_at" TEXT,
  "created_at" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  UNIQUE ("lane", "subject_id")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "local_intents_lane_status_created_idx" ON "local_intents" ("lane", "sync_status", "created_at")"#,
        ],
        required_columns: &["failure_code"],
    },
    TableDefinition {
        name: "local_sync_notices",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "local_sync_notices" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "kind" TEXT NOT NULL,
  "organization_id" TEXT,
  "object_id" TEXT NOT NULL,
  "refusal_code" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "created_at" TEXT NOT NULL
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "local_sync_notices_created_at_idx" ON "local_sync_notices" ("created_at")"#,
        ],
        required_columns: &[],
    },
    TableDefinition {
        name: "superseded_container_bindings",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "superseded_container_bindings" (
  "container_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "superseded_at" TEXT NOT NULL,
  PRIMARY KEY ("container_id", "organization_id")
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "verified_session_roots",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "verified_session_roots" (
  "organization_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "create_signer_user_id" TEXT NOT NULL,
  "root_container_id" TEXT NOT NULL,
  "root_create_signer_user_id" TEXT NOT NULL,
  "parent_id" TEXT,
  "system_slot" TEXT,
  PRIMARY KEY ("organization_id", "container_id")
)"#,
        indexes: &[],
        required_columns: &[],
    },
];
