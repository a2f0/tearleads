#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::{LOCAL_SCHEMA_LATEST_VERSION, migrate_local_schema};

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
fn v1_database_migrates_through_every_step_to_latest() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    seed_legacy_directory_documents_and_watermarks(&mut conn);
    seed_legacy_revalidations_intents_containers_and_calendar(&mut conn);
    exec_plain(
        &mut conn,
        tearleads_client::schema::LOCAL_SCHEMA_MIGRATIONS_DDL,
    );
    exec_plain(
        &mut conn,
        r#"INSERT INTO "local_schema_migrations" VALUES (1, 'baseline', 0)"#,
    );

    let state = migrate_local_schema(&mut conn, 1_765_000_000_000).unwrap();
    assert!(matches!(state, LocalSchemaState::Behind { version: 1, .. }));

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
        Some(&SqlValue::Integer(i64::from(LOCAL_SCHEMA_LATEST_VERSION)))
    );
    assert_eq!(
        migrate_local_schema(&mut conn, 1_765_000_001_000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION
        }
    );
}

#[test]
fn user_tables_without_migration_ledger_are_refused_as_diverged() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    exec_plain(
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

#[test]
fn step_42_drops_archive_table_and_missing_names_index() {
    use tearleads_client::schema::{
        CANONICAL_LOCAL_SCHEMA_MIGRATIONS, migrate_local_schema_subset,
    };

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    // Bootstrap ledger at v41 (versions 2..=41 = first 40 entries).
    let prefix_v41 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..40];
    migrate_local_schema_subset(&mut conn, prefix_v41, 1000, |_| Ok(())).unwrap();
    exec_plain(
        &mut conn,
        r#"CREATE TABLE "principal_key_envelope_archive" ("organization_id" TEXT PRIMARY KEY)"#,
    );
    exec_plain(
        &mut conn,
        r#"CREATE TABLE "document_projection_text" ("local_id" TEXT PRIMARY KEY, "text" TEXT NOT NULL, "attachment_names" TEXT)"#,
    );
    exec_plain(
        &mut conn,
        r#"CREATE INDEX "document_projection_text_missing_names_idx" ON "document_projection_text" ("local_id") WHERE "attachment_names" IS NULL"#,
    );

    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert_eq!(
        state,
        LocalSchemaState::Behind {
            version: 41,
            pending_versions: (42..=LOCAL_SCHEMA_LATEST_VERSION).collect(),
        }
    );
    let remaining = conn
        .exec(&SqlQuery {
            sql: "SELECT name FROM sqlite_master WHERE name IN ('principal_key_envelope_archive', 'document_projection_text_missing_names_idx')".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(remaining.rows.len(), 0);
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
fn step_28_adds_create_target_container_ids_and_round_trips_targets() {
    use tearleads_client::repos::documents::{
        clear_document_create_targets, list_document_create_targets, record_document_create_target,
    };
    use tearleads_client::schema::{
        CANONICAL_LOCAL_SCHEMA_MIGRATIONS, ensure_all_client_tables, migrate_local_schema_subset,
    };

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let prefix_v27 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..26];
    migrate_local_schema_subset(&mut conn, prefix_v27, 1000, |_| Ok(())).unwrap();
    exec_plain(
        &mut conn,
        r#"CREATE TABLE "documents" (
            "app_kind" TEXT NOT NULL, "local_id" TEXT NOT NULL, "document_id" TEXT,
            "updated_at" TEXT NOT NULL, PRIMARY KEY ("app_kind", "local_id")
        )"#,
    );
    exec_plain(
        &mut conn,
        r#"INSERT INTO "documents" ("app_kind", "local_id", "document_id", "updated_at")
           VALUES ('documents', 'local-1', NULL, '2026-01-01T00:00:00.000Z'),
                  ('documents', 'synced-1', 'srv-1', '2026-01-01T00:00:00.000Z')"#,
    );

    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert!(matches!(
        state,
        LocalSchemaState::Behind { version: 27, .. }
    ));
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
    assert_eq!(
        migrate_local_schema(&mut fresh, 4000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION
        }
    );
}

#[test]
fn v39_drops_dormant_metadata_sweep_requests_and_keeps_dormant_metadata() {
    use tearleads_client::schema::ensure_all_client_tables;

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut conn, 1000).unwrap();
    exec_plain(
        &mut conn,
        r#"DELETE FROM "local_schema_migrations" WHERE version >= 39"#,
    );
    exec_plain(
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
    exec_plain(
        &mut conn,
        r#"INSERT INTO "dormant_metadata_sweep_requests"
           ("organization_id", "requester_user_id", "generation", "attempt_count", "last_attempted_at", "requested_at")
           VALUES ('org-1', 'user-1', 2, 1, '2026-04-12T00:01:00.000Z', '2026-04-12T00:00:00.000Z')"#,
    );
    exec_plain(
        &mut conn,
        r#"INSERT INTO "dormant_container_metadata" ("container_id", "organization_id", "retained_at")
           VALUES ('ctr-1', 'org-1', '2026-04-12T00:00:00.000Z')"#,
    );

    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert_eq!(
        state,
        LocalSchemaState::Behind {
            version: 38,
            pending_versions: (39..=LOCAL_SCHEMA_LATEST_VERSION).collect(),
        }
    );
    let dropped = conn
        .exec(&SqlQuery {
            sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dormant_metadata_sweep_requests'".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(dropped.rows.len(), 0);
    let kept = conn
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "dormant_container_metadata""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(kept.rows.len(), 1);
}
