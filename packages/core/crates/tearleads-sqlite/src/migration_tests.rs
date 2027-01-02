#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::SqlValue;
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, migrate_local_schema};

use crate::NativeSqliteConnection;
use crate::test_support::{
    assert_schema_current, assert_upgrades_from, migrate_through, query, table_columns,
};

fn seed_legacy_directory_documents_and_watermarks(conn: &mut NativeSqliteConnection) {
    query(
        conn,
        r#"CREATE TABLE "organization_read_model_directory_users" (
            "organization_id" TEXT NOT NULL, "user_id" TEXT NOT NULL,
            "signing_public_key" TEXT NOT NULL, "encapsulation_public_key" TEXT NOT NULL,
            "signing_key_fingerprint" TEXT NOT NULL,
            PRIMARY KEY ("organization_id", "user_id")
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "organization_read_model_directory_users"
           VALUES ('org-1', 'u-1', 'pub-s', 'pub-e', 'fp-1')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "documents" (
            "app_kind" TEXT NOT NULL, "local_id" TEXT NOT NULL,
            "document_id" TEXT, "sync_failure_status" INTEGER,
            PRIMARY KEY ("app_kind", "local_id")
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "documents" VALUES ('documents', 'loc-1', 'srv-doc-1', 503)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "container_sync_watermarks" (
            "lane_kind" TEXT NOT NULL, "lane_id" TEXT NOT NULL,
            "watermark_updated_at" TEXT, "watermark_id" TEXT, "checked_at" TEXT,
            PRIMARY KEY ("lane_kind", "lane_id")
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "container_sync_watermarks" VALUES
           ('container_parent', 'c-1', '2026-01-01T00:00:00Z', 'w-1', '2026-01-01T00:00:00Z'),
           ('container_documents', 'c-1', '2026-01-01T00:00:00Z', 'w-2', '2026-01-01T00:00:00Z')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_projection_text" ("local_id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_pending_attachments" ("local_id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_void_updates" (
            "id" TEXT PRIMARY KEY NOT NULL, "content_key_epoch" INTEGER, "key_fingerprint" TEXT
        )"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_loro_windows" (
            "id" TEXT PRIMARY KEY NOT NULL, "content_key_epoch" INTEGER, "key_fingerprint" TEXT
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "document_loro_windows" VALUES ('win-1', 1, 'fp')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_sync_progress" ("local_id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "container_metadata_revalidations" (
            "container_id" TEXT PRIMARY KEY NOT NULL, "advertised_version_vector" TEXT
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "container_metadata_revalidations" VALUES ('c-1', '{}')"#,
    );
}

fn seed_legacy_revalidations_intents_containers_and_calendar(conn: &mut NativeSqliteConnection) {
    query(
        conn,
        r#"CREATE TABLE "document_history_updates" (
            "id" TEXT PRIMARY KEY NOT NULL, "source_version_vector" TEXT
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "document_history_updates" VALUES ('upd-1', NULL)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_listing_revalidations" (
            "document_id" TEXT PRIMARY KEY NOT NULL,
            "advertised_update_count" INTEGER NOT NULL,
            "revision" TEXT NOT NULL, "requested_at" TEXT NOT NULL
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "document_listing_revalidations" VALUES ('srv-doc-1', 3, 'rev-1', '2026-01-01')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "local_intents" (
            "id" TEXT PRIMARY KEY NOT NULL, "lane" TEXT NOT NULL,
            "sync_status" TEXT NOT NULL, "last_error" TEXT, "updated_at" TEXT NOT NULL
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "local_intents" VALUES
           ('i-1', 'container.create', 'pending', 'Container create waits for a listing of its parent', '2026-02-01'),
           ('i-2', 'container.create', 'pending', 'Container system slot is already taken', '2026-02-01'),
           ('i-3', 'container.create', 'pending', 'Container path exceeds maximum depth', '2026-02-01'),
           ('i-4', 'container.create', 'failed', 'Container create adoption was refused by server', '2026-02-01')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "containers" ("id" TEXT PRIMARY KEY NOT NULL, "parent_id" TEXT)"#,
    );
    query(
        conn,
        r#"INSERT INTO "containers" VALUES ('root-1', NULL), ('child-1', 'root-1')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_projection" ("local_id" TEXT PRIMARY KEY NOT NULL, "container_id" TEXT)"#,
    );
    query(
        conn,
        r#"CREATE INDEX "document_projection_container_idx" ON "document_projection" ("container_id")"#,
    );
    query(
        conn,
        r#"CREATE TABLE "passport_projection" ("id" TEXT PRIMARY KEY)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_calendar_items" (
            "local_id" TEXT NOT NULL, "item_key" TEXT NOT NULL, "category" TEXT NOT NULL,
            "title" TEXT NOT NULL DEFAULT '', "all_day" INTEGER NOT NULL DEFAULT 1,
            "start_date" TEXT NOT NULL, "start_time" TEXT, "end_date" TEXT NOT NULL,
            "end_time" TEXT, "time_zone" TEXT, "location" TEXT NOT NULL DEFAULT '',
            "notes" TEXT NOT NULL DEFAULT '', "repeat" TEXT NOT NULL DEFAULT '',
            "repeat_interval" INTEGER NOT NULL DEFAULT 1, "repeat_until" TEXT,
            "exdates" TEXT NOT NULL DEFAULT '', "row_id" TEXT,
            PRIMARY KEY ("local_id", "item_key")
        )"#,
    );
    query(
        conn,
        r#"INSERT INTO "document_calendar_items" (local_id, item_key, category, title, start_date, end_date)
           VALUES ('loc-1', 'event:1', 'event', 'Launch', '2026-06-01', '2026-06-01')"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_rotation_availability" ("id" TEXT PRIMARY KEY)"#,
    );
    query(
        conn,
        r#"CREATE TABLE "document_staged_baseline_uploads" ("id" TEXT PRIMARY KEY)"#,
    );
}

fn assert_migrated_columns_and_backfills(conn: &mut NativeSqliteConnection) {
    let dir_cols = table_columns(conn, "organization_read_model_directory_users");
    assert!(!dir_cols.contains(&"signing_public_key".to_owned()));
    assert!(!dir_cols.contains(&"encapsulation_public_key".to_owned()));
    assert!(dir_cols.contains(&"two_factor_required".to_owned()));
    assert!(dir_cols.contains(&"user_key_epoch".to_owned()));

    let doc_cols = table_columns(conn, "documents");
    assert!(!doc_cols.contains(&"sync_failure_status".to_owned()));
    for col in [
        "peer_salt",
        "committed_version",
        "sync_failure_code",
        "restored_from_backup",
        "create_target_container_ids",
    ] {
        assert!(
            doc_cols.contains(&col.to_owned()),
            "missing {col} on documents"
        );
    }

    let reval = query(
        conn,
        "SELECT local_id, document_id, advertised_access_epoch FROM document_listing_revalidations",
    );
    assert_eq!(reval.rows.len(), 1);
    assert_eq!(
        reval.rows[0].columns.get("local_id"),
        Some(&SqlValue::Text("loc-1".to_owned()))
    );
    assert_eq!(
        reval.rows[0].columns.get("advertised_access_epoch"),
        Some(&SqlValue::Integer(0))
    );

    let intents = query(
        conn,
        "SELECT id, hold_kind, hold_since, last_error, failure_code FROM local_intents ORDER BY id",
    );
    assert_eq!(
        intents.rows[0].columns.get("hold_kind"),
        Some(&SqlValue::Text("awaiting_parent_listing".to_owned()))
    );
    assert_eq!(
        intents.rows[0].columns.get("last_error"),
        Some(&SqlValue::Null)
    );
    assert_eq!(
        intents.rows[1].columns.get("hold_kind"),
        Some(&SqlValue::Text("slot_taken".to_owned()))
    );
    assert_eq!(
        intents.rows[2].columns.get("hold_kind"),
        Some(&SqlValue::Text("path_too_deep".to_owned()))
    );
    assert_eq!(
        intents.rows[3].columns.get("failure_code"),
        Some(&SqlValue::Text("foreign_container_create".to_owned()))
    );
}

fn assert_migrated_watermarks_windows_and_projections(conn: &mut NativeSqliteConnection) {
    // Steps 4, 9, 11, 14 on container_sync_watermarks & metadata revalidations
    let wm_cols = table_columns(conn, "container_sync_watermarks");
    assert!(wm_cols.contains(&"cursor_format".to_owned()));
    let wm_rows = query(
        conn,
        "SELECT lane_kind, cursor_format, watermark_id, watermark_updated_at, checked_at \
                  FROM container_sync_watermarks ORDER BY lane_kind",
    );
    assert_eq!(wm_rows.rows.len(), 2);
    // container_documents: steps 11 & 14 cleared watermark_id, watermark_updated_at, checked_at
    assert_eq!(
        wm_rows.rows[0].columns.get("cursor_format"),
        Some(&SqlValue::Integer(1))
    );
    assert_eq!(
        wm_rows.rows[0].columns.get("watermark_id"),
        Some(&SqlValue::Null)
    );
    assert_eq!(
        wm_rows.rows[0].columns.get("watermark_updated_at"),
        Some(&SqlValue::Null)
    );
    assert_eq!(
        wm_rows.rows[0].columns.get("checked_at"),
        Some(&SqlValue::Null)
    );
    // container_parent: step 9 cleared watermark_id & watermark_updated_at while preserving checked_at
    assert_eq!(
        wm_rows.rows[1].columns.get("watermark_id"),
        Some(&SqlValue::Null)
    );
    assert_eq!(
        wm_rows.rows[1].columns.get("watermark_updated_at"),
        Some(&SqlValue::Null)
    );
    assert_ne!(
        wm_rows.rows[1].columns.get("checked_at"),
        Some(&SqlValue::Null)
    );

    // Steps 5, 6, 7, 9, 10, 15, 19
    assert!(
        table_columns(conn, "document_projection_text").contains(&"attachment_names".to_owned())
    );
    assert!(table_columns(conn, "document_pending_attachments").contains(&"requeued".to_owned()));
    let void_cols = table_columns(conn, "document_void_updates");
    assert!(!void_cols.contains(&"content_key_epoch".to_owned()));
    assert!(!void_cols.contains(&"key_fingerprint".to_owned()));
    let win_cols = table_columns(conn, "document_loro_windows");
    assert!(!win_cols.contains(&"content_key_epoch".to_owned()));
    assert!(!win_cols.contains(&"key_fingerprint".to_owned()));
    assert!(win_cols.contains(&"kind".to_owned()));
    assert!(
        table_columns(conn, "document_sync_progress").contains(&"through_update_count".to_owned())
    );
    let reval_cols = table_columns(conn, "container_metadata_revalidations");
    assert!(reval_cols.contains(&"advertised_update_count".to_owned()));
    assert!(!reval_cols.contains(&"advertised_version_vector".to_owned()));
    assert!(
        !table_columns(conn, "document_history_updates")
            .contains(&"source_version_vector".to_owned())
    );
    assert!(table_columns(conn, "document_projection").contains(&"icon".to_owned()));
}

#[test]
fn v1_database_migrates_through_every_step_to_latest() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    seed_legacy_directory_documents_and_watermarks(&mut conn);
    seed_legacy_revalidations_intents_containers_and_calendar(&mut conn);
    query(
        &mut conn,
        tearleads_client::schema::LOCAL_SCHEMA_MIGRATIONS_DDL,
    );
    query(
        &mut conn,
        r#"INSERT INTO "local_schema_migrations" VALUES (1, 'baseline', 0)"#,
    );

    assert_upgrades_from(&mut conn, 1, 1_765_000_000_000);

    assert_migrated_columns_and_backfills(&mut conn);
    assert_migrated_watermarks_windows_and_projections(&mut conn);

    let containers = query(
        &mut conn,
        "SELECT id, root_lane_member FROM containers ORDER BY id",
    );
    assert_eq!(
        containers.rows[0].columns.get("root_lane_member"),
        Some(&SqlValue::Integer(0))
    );
    assert_eq!(
        containers.rows[1].columns.get("root_lane_member"),
        Some(&SqlValue::Integer(1))
    );

    let cal_cols = table_columns(&mut conn, "document_calendar_items");
    assert!(cal_cols.contains(&"calendar_item_rowid".to_owned()));

    let dropped = query(
        &mut conn,
        "SELECT name FROM sqlite_master WHERE name IN (\
                  'passport_projection', 'document_projection_container_idx', \
                  'document_rotation_availability', 'document_staged_baseline_uploads')",
    );
    assert_eq!(dropped.rows.len(), 0);
    assert_ne!(table_columns(&mut conn, "local_sync_notices").len(), 0);

    let ledger_count = query(
        &mut conn,
        "SELECT count(*) AS n FROM local_schema_migrations",
    );
    assert_eq!(
        ledger_count.rows[0].columns.get("n"),
        Some(&SqlValue::Integer(i64::from(LOCAL_SCHEMA_LATEST_VERSION)))
    );
    assert_schema_current(&mut conn, 1_765_000_001_000);
}

#[test]
fn user_tables_without_migration_ledger_are_refused_as_diverged() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(
        &mut conn,
        r#"CREATE TABLE "documents" ("id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    let err = migrate_local_schema(&mut conn, 1_765_000_000_000).unwrap_err();
    assert!(matches!(
        err,
        tearleads_client::schema::SchemaError::Refused(ref msg)
        if msg.contains("local_schema_migrations")
    ));
}

fn count(conn: &mut NativeSqliteConnection, sql: &str) -> usize {
    query(conn, sql).rows.len()
}

/// Runs `setup` on a database at version `from`, upgrades it, and counts the rows of each query.
fn rows_after_upgrade<const N: usize>(from: u32, setup: &[&str], queries: [&str; N]) -> [usize; N] {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    migrate_through(&mut conn, from);
    for sql in setup {
        query(&mut conn, sql);
    }
    assert_upgrades_from(&mut conn, from, 2000);
    queries.map(|sql| count(&mut conn, sql))
}

#[test]
fn step_42_drops_archive_table_and_missing_names_index() {
    let left = rows_after_upgrade(
        41,
        &[
            r#"CREATE TABLE "principal_key_envelope_archive" ("organization_id" TEXT PRIMARY KEY)"#,
            r#"CREATE TABLE "document_projection_text" ("local_id" TEXT PRIMARY KEY, "text" TEXT NOT NULL, "attachment_names" TEXT)"#,
            r#"CREATE INDEX "document_projection_text_missing_names_idx" ON "document_projection_text" ("local_id") WHERE "attachment_names" IS NULL"#,
        ],
        [
            "SELECT name FROM sqlite_master WHERE name IN ('principal_key_envelope_archive', 'document_projection_text_missing_names_idx')",
        ],
    );
    assert_eq!(left, [0]);
}

#[test]
fn step_43_drops_the_discovery_tables_and_keeps_the_owed_reads() {
    let left = rows_after_upgrade(
        42,
        &[
            r#"CREATE TABLE "document_discovery_heads" ("document_id" TEXT, "organization_id" TEXT)"#,
            r#"CREATE TABLE "document_discovery_sequence" ("id" TEXT PRIMARY KEY)"#,
            r#"CREATE TABLE "pending_document_discoveries" ("container_id" TEXT, "document_id" TEXT)"#,
            r#"CREATE INDEX "pending_document_discoveries_document_idx" ON "pending_document_discoveries" ("document_id", "container_id")"#,
            r#"CREATE TABLE "document_listing_revalidations" ("local_id" TEXT PRIMARY KEY)"#,
            r#"INSERT INTO "document_discovery_sequence" VALUES ('requests')"#,
            r#"INSERT INTO "document_listing_revalidations" VALUES ('doc-1')"#,
        ],
        [
            "SELECT name FROM sqlite_master WHERE name LIKE '%discover%'",
            "SELECT local_id FROM document_listing_revalidations",
        ],
    );
    assert_eq!(left, [0, 1]);
}

#[test]
fn step_44_drops_the_owed_resumes_and_keeps_the_pauses() {
    let left = rows_after_upgrade(
        43,
        &[
            r#"CREATE TABLE "organization_sync_pauses" ("organization_id" TEXT PRIMARY KEY)"#,
            r#"CREATE TABLE "organization_sync_resume_resets" ("organization_id" TEXT PRIMARY KEY, "resume_nonce" TEXT)"#,
            r#"INSERT INTO "organization_sync_pauses" VALUES ('org-1')"#,
            r#"INSERT INTO "organization_sync_resume_resets" VALUES ('org-2', 'nonce')"#,
        ],
        [
            "SELECT name FROM sqlite_master WHERE name = 'organization_sync_resume_resets'",
            "SELECT organization_id FROM organization_sync_pauses",
        ],
    );
    assert_eq!(left, [0, 1]);
}

#[test]
fn step_22_deletes_rotation_windows_while_preserving_read_windows() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    migrate_through(&mut conn, 21);

    query(
        &mut conn,
        r#"CREATE TABLE "document_loro_windows" ("id" TEXT PRIMARY KEY NOT NULL, "kind" TEXT NOT NULL)"#,
    );
    query(
        &mut conn,
        r#"INSERT INTO "document_loro_windows" VALUES ('w-read', 'read'), ('w-rot', 'rotation')"#,
    );

    assert_upgrades_from(&mut conn, 21, 2000);

    let remaining = query(
        &mut conn,
        "SELECT id, kind FROM document_loro_windows ORDER BY id",
    );
    assert_eq!(remaining.rows.len(), 1);
    assert_eq!(
        remaining.rows[0].columns.get("id"),
        Some(&SqlValue::Text("w-read".to_owned()))
    );
}

#[test]
fn step_28_adds_create_target_container_ids_and_round_trips_targets() {
    use tearleads_client::repos::documents::{
        clear_document_create_targets, list_document_create_targets, record_document_create_target,
    };
    use tearleads_client::schema::ensure_all_client_tables;

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    migrate_through(&mut conn, 27);
    query(
        &mut conn,
        r#"CREATE TABLE "documents" (
            "app_kind" TEXT NOT NULL, "local_id" TEXT NOT NULL, "document_id" TEXT,
            "updated_at" TEXT NOT NULL, PRIMARY KEY ("app_kind", "local_id")
        )"#,
    );
    query(
        &mut conn,
        r#"INSERT INTO "documents" ("app_kind", "local_id", "document_id", "updated_at")
           VALUES ('documents', 'local-1', NULL, '2026-01-01T00:00:00.000Z'),
                  ('documents', 'synced-1', 'srv-1', '2026-01-01T00:00:00.000Z')"#,
    );

    assert_upgrades_from(&mut conn, 27, 2000);
    assert!(
        table_columns(&mut conn, "documents").contains(&"create_target_container_ids".to_owned())
    );

    assert_eq!(
        list_document_create_targets(&mut conn, "documents", "local-1").unwrap(),
        Vec::<String>::new()
    );
    record_document_create_target(&mut conn, "documents", "local-1", "drafts").unwrap();
    record_document_create_target(&mut conn, "documents", "local-1", "drafts").unwrap();
    record_document_create_target(&mut conn, "documents", "local-1", "archive").unwrap();
    record_document_create_target(&mut conn, "documents", "synced-1", "drafts").unwrap();
    assert_eq!(
        list_document_create_targets(&mut conn, "documents", "local-1").unwrap(),
        vec!["drafts".to_owned(), "archive".to_owned()]
    );
    assert_eq!(
        list_document_create_targets(&mut conn, "documents", "synced-1").unwrap(),
        Vec::<String>::new()
    );
    clear_document_create_targets(&mut conn, "documents", "local-1").unwrap();
    assert_eq!(
        list_document_create_targets(&mut conn, "documents", "local-1").unwrap(),
        Vec::<String>::new()
    );

    let mut fresh = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut fresh, 3000).unwrap();
    assert_schema_current(&mut fresh, 4000);
}

#[test]
fn v39_drops_dormant_metadata_sweep_requests_and_keeps_dormant_metadata() {
    use tearleads_client::schema::ensure_all_client_tables;

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut conn, 1000).unwrap();
    query(
        &mut conn,
        r#"DELETE FROM "local_schema_migrations" WHERE version >= 39"#,
    );
    query(
        &mut conn,
        r#"CREATE TABLE "dormant_metadata_sweep_requests" (
            "organization_id" TEXT NOT NULL,
            "requester_user_id" TEXT NOT NULL,
            "generation" INTEGER NOT NULL DEFAULT 1,
            "attempt_count" INTEGER NOT NULL DEFAULT 0,
            "last_attempted_at" TEXT,
            "requested_at" TEXT NOT NULL,
            PRIMARY KEY ("organization_id", "requester_user_id")
        )"#,
    );
    query(
        &mut conn,
        r#"INSERT INTO "dormant_metadata_sweep_requests"
           ("organization_id", "requester_user_id", "generation", "attempt_count", "last_attempted_at", "requested_at")
           VALUES ('org-1', 'user-1', 2, 1, '2026-04-12T00:01:00.000Z', '2026-04-12T00:00:00.000Z')"#,
    );
    query(
        &mut conn,
        r#"INSERT INTO "dormant_container_metadata" ("container_id", "organization_id", "retained_at")
           VALUES ('ctr-1', 'org-1', '2026-04-12T00:00:00.000Z')"#,
    );

    assert_upgrades_from(&mut conn, 38, 2000);
    let dropped = query(
        &mut conn,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dormant_metadata_sweep_requests'",
    );
    assert_eq!(dropped.rows.len(), 0);
    let kept = query(
        &mut conn,
        r#"SELECT container_id FROM "dormant_container_metadata""#,
    );
    assert_eq!(kept.rows.len(), 1);
}
