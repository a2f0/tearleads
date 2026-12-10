//! Canonical SQLite tables for document projections, attachment projections, calendar indexes, FTS5 search indexes, and host projections.

use super::{TableCategory, TableDefinition, TableKind};

pub(super) const DOCUMENT_PROJECTION_TABLES: &[TableDefinition] = &[
    TableDefinition {
        name: "contact_projection",
        kind: TableKind::Table,
        category: TableCategory::HostProjection,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "contact_projection" (
  "local_id" TEXT NOT NULL PRIMARY KEY,
  "document_id" TEXT,
  "container_id" TEXT,
  "first_name" TEXT NOT NULL DEFAULT '',
  "last_name" TEXT NOT NULL DEFAULT '',
  "nickname" TEXT NOT NULL DEFAULT '',
  "birthday" TEXT NOT NULL DEFAULT '',
  "user_id" TEXT,
  "encapsulation_public_key" TEXT,
  "is_self" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TEXT NOT NULL
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "contact_projection_container_idx" ON "contact_projection" ("container_id")"#,
        ],
        required_columns: &["birthday"],
    },
    TableDefinition {
        name: "document_attachment_blob_projection",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_attachment_blob_projection" (
  "local_id" TEXT NOT NULL,
  "slot_id" TEXT NOT NULL,
  "blob_id" TEXT,
  "storage_key" TEXT NOT NULL,
  "mime_type" TEXT,
  "byte_length" INTEGER NOT NULL,
  "content_sha256" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  "detached_at" TEXT,
  PRIMARY KEY ("local_id", "slot_id")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_attachment_blob_projection_storage_key_idx" ON "document_attachment_blob_projection" ("storage_key")"#,
        ],
        required_columns: &["content_sha256"],
    },
    TableDefinition {
        name: "document_calendar_index",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_calendar_index" (
  "local_id" TEXT NOT NULL PRIMARY KEY,
  "index_version" INTEGER NOT NULL DEFAULT 1,
  "snapshot_end_version" TEXT NOT NULL DEFAULT '',
  "is_calendar_source" INTEGER NOT NULL DEFAULT 0,
  "calendar_color" TEXT,
  "calendar_description" TEXT,
  "calendar_time_zone" TEXT
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_calendar_index_version_idx" ON "document_calendar_index" ("index_version")"#,
            r#"CREATE INDEX IF NOT EXISTS "document_calendar_index_source_idx" ON "document_calendar_index" ("is_calendar_source")"#,
        ],
        required_columns: &[],
    },
    TableDefinition {
        name: "document_calendar_items",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_calendar_items" (
  "calendar_item_rowid" INTEGER PRIMARY KEY,
  "local_id" TEXT NOT NULL,
  "item_key" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "all_day" INTEGER NOT NULL DEFAULT 1,
  "start_date" TEXT NOT NULL,
  "start_time" TEXT,
  "end_date" TEXT NOT NULL,
  "end_time" TEXT,
  "time_zone" TEXT,
  "location" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "repeat" TEXT NOT NULL DEFAULT '',
  "repeat_interval" INTEGER NOT NULL DEFAULT 1,
  "repeat_until" TEXT,
  "exdates" TEXT NOT NULL DEFAULT '',
  "row_id" TEXT,
  UNIQUE ("local_id", "item_key")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_calendar_items_repeat_dates_idx" ON "document_calendar_items" ("repeat", "start_date", "end_date")"#,
            r#"CREATE INDEX IF NOT EXISTS "document_calendar_items_category_dates_idx" ON "document_calendar_items" ("category", "start_date")"#,
        ],
        required_columns: &["calendar_item_rowid"],
    },
    TableDefinition {
        name: "document_calendar_items_fts_trigram",
        kind: TableKind::Virtual,
        category: TableCategory::Fts5Virtual,
        create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_calendar_items_fts_trigram" USING fts5(
  title,
  location,
  notes,
  content='document_calendar_items',
  content_rowid='calendar_item_rowid',
  tokenize='trigram remove_diacritics 1'
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "document_calendar_items_fts_word",
        kind: TableKind::Virtual,
        category: TableCategory::Fts5Virtual,
        create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_calendar_items_fts_word" USING fts5(
  title,
  location,
  notes,
  content='document_calendar_items',
  content_rowid='calendar_item_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "document_container_projection",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_container_projection" (
  "document_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("document_id", "container_id")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_container_projection_container_idx" ON "document_container_projection" ("container_id", "document_id")"#,
        ],
        required_columns: &[],
    },
    TableDefinition {
        name: "document_pending_attachments",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_pending_attachments" (
  "local_id" TEXT NOT NULL,
  "slot_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "mime_type" TEXT,
  "storage_key" TEXT NOT NULL,
  "byte_length" INTEGER NOT NULL,
  "content_sha256" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "requeued" INTEGER NOT NULL DEFAULT 0,
  "upload_blob_id" TEXT,
  "upload_content_key" TEXT,
  "upload_iv" TEXT,
  "upload_content_key_epoch" INTEGER,
  "upload_part_size" INTEGER,
  "upload_plaintext_sha256" TEXT,
  "upload_stage_id" TEXT,
  PRIMARY KEY ("local_id", "slot_id")
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_pending_attachments_storage_key_idx" ON "document_pending_attachments" ("storage_key")"#,
        ],
        required_columns: &["content_sha256", "requeued"],
    },
    TableDefinition {
        name: "document_projection",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_projection" (
  "local_id" TEXT PRIMARY KEY,
  "document_id" TEXT,
  "container_id" TEXT,
  "organization_id" TEXT,
  "document_kind" TEXT NOT NULL DEFAULT 'note',
  "icon" TEXT,
  "title" TEXT NOT NULL DEFAULT 'Untitled note',
  "updated_at" TEXT NOT NULL
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_projection_container_updated_idx" ON "document_projection" ("container_id", "updated_at", "local_id") WHERE "container_id" IS NOT NULL"#,
            r#"CREATE INDEX IF NOT EXISTS "document_projection_orphan_organization_idx" ON "document_projection" ("organization_id") WHERE "container_id" IS NULL"#,
            r#"CREATE INDEX IF NOT EXISTS "document_projection_document_idx" ON "document_projection" ("document_id") WHERE "document_id" IS NOT NULL"#,
        ],
        required_columns: &["icon"],
    },
    TableDefinition {
        name: "document_projection_text",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_projection_text" (
  "local_id" TEXT PRIMARY KEY,
  "text" TEXT NOT NULL,
  "attachment_names" TEXT
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_projection_text_missing_names_idx" ON "document_projection_text" ("local_id") WHERE "attachment_names" IS NULL"#,
        ],
        required_columns: &["attachment_names"],
    },
    TableDefinition {
        name: "document_recorded_attachment_slots",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_recorded_attachment_slots" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "slot_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "seen_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id", "slot_id")
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "document_search_content",
        kind: TableKind::Table,
        category: TableCategory::ClientSdk,
        create_sql: r#"CREATE TABLE IF NOT EXISTS "document_search_content" (
  "search_rowid" INTEGER PRIMARY KEY,
  "local_id" TEXT NOT NULL UNIQUE,
  "title" TEXT NOT NULL DEFAULT '',
  "structured_text" TEXT NOT NULL DEFAULT '',
  "attachment_text" TEXT NOT NULL DEFAULT '',
  "body_text" TEXT NOT NULL DEFAULT '',
  "type_text" TEXT NOT NULL DEFAULT '',
  "index_version" INTEGER NOT NULL DEFAULT 1,
  "snapshot_end_version" TEXT NOT NULL DEFAULT ''
)"#,
        indexes: &[
            r#"CREATE INDEX IF NOT EXISTS "document_search_content_version_idx" ON "document_search_content" ("index_version")"#,
        ],
        required_columns: &["type_text"],
    },
    TableDefinition {
        name: "document_search_fts_trigram",
        kind: TableKind::Virtual,
        category: TableCategory::Fts5Virtual,
        create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_trigram" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)"#,
        indexes: &[],
        required_columns: &[],
    },
    TableDefinition {
        name: "document_search_fts_word",
        kind: TableKind::Virtual,
        category: TableCategory::Fts5Virtual,
        create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_word" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#,
        indexes: &[],
        required_columns: &[],
    },
];
