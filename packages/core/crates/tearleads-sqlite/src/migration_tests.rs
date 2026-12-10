#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::migrate_local_schema;

use crate::NativeSqliteConnection;

fn exec_plain(conn: &mut NativeSqliteConnection, sql: &str) {
    conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
}

fn table_columns(conn: &mut NativeSqliteConnection, table: &str) -> Vec<String> {
    let res = conn
        .exec(&SqlQuery {
            sql: "SELECT name FROM pragma_table_info(?1)".to_owned(),
            bindings: vec![SqlValue::Text(table.to_owned())],
        })
        .unwrap();
    res.rows
        .into_iter()
        .filter_map(|row| match row.columns.get("name") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

fn seed_legacy_directory_documents_and_watermarks(conn: &mut NativeSqliteConnection) {
    exec_plain(
        conn,
        r#"CREATE TABLE "organization_read_model_directory_users" (
            "organization_id" TEXT NOT NULL, "user_id" TEXT NOT NULL,
            "signing_public_key" TEXT NOT NULL, "encapsulation_public_key" TEXT NOT NULL,
            "signing_key_fingerprint" TEXT NOT NULL,
            PRIMARY KEY ("organization_id", "user_id")
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "organization_read_model_directory_users"
           VALUES ('org-1', 'u-1', 'pub-s', 'pub-e', 'fp-1')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "documents" (
            "app_kind" TEXT NOT NULL, "local_id" TEXT NOT NULL,
            "document_id" TEXT, "sync_failure_status" INTEGER,
            PRIMARY KEY ("app_kind", "local_id")
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "documents" VALUES ('documents', 'loc-1', 'srv-doc-1', 503)"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "container_sync_watermarks" (
            "lane_kind" TEXT NOT NULL, "lane_id" TEXT NOT NULL,
            "watermark_updated_at" TEXT, "watermark_id" TEXT, "checked_at" TEXT,
            PRIMARY KEY ("lane_kind", "lane_id")
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "container_sync_watermarks" VALUES
           ('container_parent', 'c-1', '2026-01-01T00:00:00Z', 'w-1', '2026-01-01T00:00:00Z'),
           ('container_documents', 'c-1', '2026-01-01T00:00:00Z', 'w-2', '2026-01-01T00:00:00Z')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_projection_text" ("local_id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_pending_attachments" ("local_id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_void_updates" (
            "id" TEXT PRIMARY KEY NOT NULL, "content_key_epoch" INTEGER, "key_fingerprint" TEXT
        )"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_loro_windows" (
            "id" TEXT PRIMARY KEY NOT NULL, "content_key_epoch" INTEGER, "key_fingerprint" TEXT
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "document_loro_windows" VALUES ('win-1', 1, 'fp')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_sync_progress" ("local_id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "container_metadata_revalidations" (
            "container_id" TEXT PRIMARY KEY NOT NULL, "advertised_version_vector" TEXT
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "container_metadata_revalidations" VALUES ('c-1', '{}')"#,
    );
}

fn seed_legacy_revalidations_intents_containers_and_calendar(conn: &mut NativeSqliteConnection) {
    exec_plain(
        conn,
        r#"CREATE TABLE "document_history_updates" (
            "id" TEXT PRIMARY KEY NOT NULL, "source_version_vector" TEXT
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "document_history_updates" VALUES ('upd-1', NULL)"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_listing_revalidations" (
            "document_id" TEXT PRIMARY KEY NOT NULL,
            "advertised_update_count" INTEGER NOT NULL,
            "revision" TEXT NOT NULL, "requested_at" TEXT NOT NULL
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "document_listing_revalidations" VALUES ('srv-doc-1', 3, 'rev-1', '2026-01-01')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "local_intents" (
            "id" TEXT PRIMARY KEY NOT NULL, "lane" TEXT NOT NULL,
            "sync_status" TEXT NOT NULL, "last_error" TEXT, "updated_at" TEXT NOT NULL
        )"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "local_intents" VALUES
           ('i-1', 'container.create', 'pending', 'Container create waits for a listing of its parent', '2026-02-01'),
           ('i-2', 'container.create', 'pending', 'Container system slot is already taken', '2026-02-01'),
           ('i-3', 'container.create', 'pending', 'Container path exceeds maximum depth', '2026-02-01'),
           ('i-4', 'container.create', 'failed', 'Container create adoption was refused by server', '2026-02-01')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "containers" ("id" TEXT PRIMARY KEY NOT NULL, "parent_id" TEXT)"#,
    );
    exec_plain(
        conn,
        r#"INSERT INTO "containers" VALUES ('root-1', NULL), ('child-1', 'root-1')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_projection" ("local_id" TEXT PRIMARY KEY NOT NULL, "container_id" TEXT)"#,
    );
    exec_plain(
        conn,
        r#"CREATE INDEX "document_projection_container_idx" ON "document_projection" ("container_id")"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "passport_projection" ("id" TEXT PRIMARY KEY)"#,
    );
    exec_plain(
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
    exec_plain(
        conn,
        r#"INSERT INTO "document_calendar_items" (local_id, item_key, category, title, start_date, end_date)
           VALUES ('loc-1', 'event:1', 'event', 'Launch', '2026-06-01', '2026-06-01')"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_rotation_availability" ("id" TEXT PRIMARY KEY)"#,
    );
    exec_plain(
        conn,
        r#"CREATE TABLE "document_staged_baseline_uploads" ("id" TEXT PRIMARY KEY)"#,
    );
}

fn assert_migrated_columns_and_backfills(conn: &mut NativeSqliteConnection) {
    let dir_cols = table_columns(conn, "organization_read_model_directory_users");
    assert!(!dir_cols.contains(&"signing_public_key".to_owned()));
    assert!(!dir_cols.contains(&"encapsulation_public_key".to_owned()));
    assert!(dir_cols.contains(&"two_factor_required".to_owned()));

    let doc_cols = table_columns(conn, "documents");
    assert!(!doc_cols.contains(&"sync_failure_status".to_owned()));
    for col in [
        "peer_salt",
        "committed_version",
        "sync_failure_code",
        "restored_from_backup",
    ] {
        assert!(
            doc_cols.contains(&col.to_owned()),
            "missing {col} on documents"
        );
    }

    let reval = conn
        .exec(&SqlQuery {
            sql: "SELECT local_id, document_id, advertised_access_epoch FROM document_listing_revalidations".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(reval.rows.len(), 1);
    assert_eq!(
        reval.rows[0].columns.get("local_id"),
        Some(&SqlValue::Text("loc-1".to_owned()))
    );
    assert_eq!(
        reval.rows[0].columns.get("advertised_access_epoch"),
        Some(&SqlValue::Integer(0))
    );

    let intents = conn
        .exec(&SqlQuery {
            sql: "SELECT id, hold_kind, hold_since, last_error, failure_code FROM local_intents ORDER BY id".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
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
    let wm_rows = conn
        .exec(&SqlQuery {
            sql: "SELECT lane_kind, cursor_format, watermark_id, watermark_updated_at, checked_at \
                  FROM container_sync_watermarks ORDER BY lane_kind"
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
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
fn legacy_database_migrates_through_every_step_v2_to_v25() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    seed_legacy_directory_documents_and_watermarks(&mut conn);
    seed_legacy_revalidations_intents_containers_and_calendar(&mut conn);

    let state = migrate_local_schema(&mut conn, 1_765_000_000_000).unwrap();
    assert!(matches!(state, LocalSchemaState::Legacy { .. }));

    assert_migrated_columns_and_backfills(&mut conn);
    assert_migrated_watermarks_windows_and_projections(&mut conn);

    let containers = conn
        .exec(&SqlQuery {
            sql: "SELECT id, root_lane_member FROM containers ORDER BY id".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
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

    let dropped = conn
        .exec(&SqlQuery {
            sql: "SELECT name FROM sqlite_master WHERE name IN (\
                  'passport_projection', 'document_projection_container_idx', \
                  'document_rotation_availability', 'document_staged_baseline_uploads')"
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(dropped.rows.len(), 0);
    assert_ne!(table_columns(&mut conn, "local_sync_notices").len(), 0);

    let ledger_count = conn
        .exec(&SqlQuery {
            sql: "SELECT count(*) AS n FROM local_schema_migrations".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        ledger_count.rows[0].columns.get("n"),
        Some(&SqlValue::Integer(26))
    );
    assert_eq!(
        migrate_local_schema(&mut conn, 1_765_000_001_000).unwrap(),
        LocalSchemaState::Current { version: 26 }
    );
}

#[test]
fn step_22_deletes_rotation_windows_while_preserving_read_windows() {
    use tearleads_client::schema::{
        CANONICAL_LOCAL_SCHEMA_MIGRATIONS, migrate_local_schema_subset,
    };

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    // Bootstrap ledger at v21 (versions 2..=21 = first 20 entries).
    let prefix_v21 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..20];
    migrate_local_schema_subset(&mut conn, prefix_v21, 1000, |_| Ok(())).unwrap();

    exec_plain(
        &mut conn,
        r#"CREATE TABLE "document_loro_windows" ("id" TEXT PRIMARY KEY NOT NULL, "kind" TEXT NOT NULL)"#,
    );
    exec_plain(
        &mut conn,
        r#"INSERT INTO "document_loro_windows" VALUES ('w-read', 'read'), ('w-rot', 'rotation')"#,
    );

    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert!(matches!(
        state,
        LocalSchemaState::Behind { version: 21, .. }
    ));

    let remaining = conn
        .exec(&SqlQuery {
            sql: "SELECT id, kind FROM document_loro_windows ORDER BY id".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(remaining.rows.len(), 1);
    assert_eq!(
        remaining.rows[0].columns.get("id"),
        Some(&SqlValue::Text("w-read".to_owned()))
    );
}

#[test]
fn step_26_adds_search_type_text_and_drops_stale_word_fts_tables() {
    use tearleads_client::schema::{
        CANONICAL_LOCAL_SCHEMA_MIGRATIONS, migrate_local_schema_subset,
    };

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    // Bootstrap ledger at v25 (versions 2..=25 = first 24 entries).
    let prefix_v25 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..24];
    migrate_local_schema_subset(&mut conn, prefix_v25, 1000, |_| Ok(())).unwrap();

    exec_plain(
        &mut conn,
        r#"CREATE TABLE "document_search_content" (
            "search_rowid" INTEGER PRIMARY KEY,
            "local_id" TEXT NOT NULL UNIQUE,
            "title" TEXT NOT NULL DEFAULT '',
            "structured_text" TEXT NOT NULL DEFAULT '',
            "attachment_text" TEXT NOT NULL DEFAULT '',
            "body_text" TEXT NOT NULL DEFAULT '',
            "index_version" INTEGER NOT NULL DEFAULT 1,
            "snapshot_end_version" TEXT NOT NULL DEFAULT ''
        )"#,
    );
    exec_plain(
        &mut conn,
        r#"CREATE VIRTUAL TABLE "document_search_fts_word" USING fts5(
            title, structured_text, attachment_text, body_text,
            content='document_search_content', content_rowid='search_rowid',
            tokenize='unicode61 remove_diacritics 2'
        )"#,
    );
    exec_plain(
        &mut conn,
        r#"CREATE TABLE "container_search_content" (
            "search_rowid" INTEGER PRIMARY KEY,
            "container_id" TEXT NOT NULL UNIQUE,
            "source_name" TEXT NOT NULL DEFAULT '',
            "name" TEXT NOT NULL DEFAULT ''
        )"#,
    );
    exec_plain(
        &mut conn,
        r#"CREATE VIRTUAL TABLE "container_search_fts_word" USING fts5(
            name,
            content='container_search_content', content_rowid='search_rowid',
            tokenize='unicode61 remove_diacritics 2'
        )"#,
    );

    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert!(matches!(
        state,
        LocalSchemaState::Behind { version: 25, .. }
    ));
    assert!(table_columns(&mut conn, "document_search_content").contains(&"type_text".to_owned()));
    assert!(table_columns(&mut conn, "container_search_content").contains(&"type_text".to_owned()));

    let stale_fts = conn
        .exec(&SqlQuery {
            sql: "SELECT name FROM sqlite_master WHERE name IN ('document_search_fts_word', 'container_search_fts_word')".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(stale_fts.rows.len(), 0);
}
