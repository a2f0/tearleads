#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LOCAL_SCHEMA_LATEST_VERSION, SchemaError, all_tables,
    client_sdk_tables, ensure_all_client_tables, ensure_full_database_schema, ensure_tables,
    find_table, migrate_local_schema, migrate_local_schema_subset, with_savepoint,
};

use crate::NativeSqliteConnection;

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!(
        "tearleads-sqlite-schema-{prefix}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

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

#[test]
fn full_canonical_schema_boots_on_persistent_chacha20_sqlite_with_fts5_and_vacuum() {
    let dir = temp_dir("full-schema");
    let db_path = dir.join("client.db");
    let path_str = db_path.to_str().unwrap();
    let key = [0x5A_u8; 32];
    let now_ms = 1_765_000_000_000_i64;

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        ensure_full_database_schema(&mut conn, now_ms).unwrap();

        let objects = conn
            .exec(&SqlQuery {
                sql: "SELECT name, type FROM sqlite_master \
                      WHERE type IN ('table', 'index') \
                        AND name NOT LIKE 'sqlite_%' \
                        AND name NOT LIKE '%_fts_word_%' \
                        AND name NOT LIKE '%_fts_trigram_%' \
                      ORDER BY type ASC, name ASC"
                    .to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();

        let mut actual_tables = Vec::new();
        let mut actual_indexes = Vec::new();
        for row in objects.rows {
            let name = match row.columns.get("name") {
                Some(SqlValue::Text(s)) => s.clone(),
                _ => continue,
            };
            match row.columns.get("type") {
                Some(SqlValue::Text(t)) if t == "table" => actual_tables.push(name),
                Some(SqlValue::Text(t)) if t == "index" => actual_indexes.push(name),
                _ => {}
            }
        }

        let expected_tables: Vec<String> = all_tables().iter().map(|t| t.name.to_owned()).collect();
        assert_eq!(actual_tables, expected_tables);
        assert_eq!(actual_indexes.len(), 49);

        // Exercise external-content FTS5 (word + trigram) and confirm survival across VACUUM.
        conn.exec(&SqlQuery {
            sql: "INSERT INTO document_search_content (local_id, title, body_text) VALUES (?1, ?2, ?3)".to_owned(),
            bindings: vec![
                SqlValue::Text("doc-1".to_owned()),
                SqlValue::Text("Café Architecture".to_owned()),
                SqlValue::Text("Co-located Rust SQLite engine".to_owned()),
            ],
        })
        .unwrap();
        exec_plain(
            &mut conn,
            "INSERT INTO document_search_fts_word(document_search_fts_word) VALUES('rebuild')",
        );
        exec_plain(
            &mut conn,
            "INSERT INTO document_search_fts_trigram(document_search_fts_trigram) VALUES('rebuild')",
        );
        exec_plain(&mut conn, "VACUUM");

        let word_hit = conn
            .exec(&SqlQuery {
                sql: "SELECT c.local_id FROM document_search_fts_word f \
                      JOIN document_search_content c ON c.search_rowid = f.rowid \
                      WHERE document_search_fts_word MATCH 'cafe'"
                    .to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        assert_eq!(word_hit.rows.len(), 1);

        let trigram_hit = conn
            .exec(&SqlQuery {
                sql: "SELECT c.local_id FROM document_search_fts_trigram f \
                      JOIN document_search_content c ON c.search_rowid = f.rowid \
                      WHERE document_search_fts_trigram MATCH '\"chitect\"'"
                    .to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        assert_eq!(trigram_hit.rows.len(), 1);

        let integrity = conn
            .exec(&SqlQuery {
                sql: "PRAGMA integrity_check".to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        assert_eq!(
            integrity.rows[0].columns.get("integrity_check"),
            Some(&SqlValue::Text("ok".to_owned()))
        );
    }

    // Reopen encrypted database from disk: ledger must already be Current(29).
    {
        let mut reopened = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        let state = migrate_local_schema(&mut reopened, now_ms + 1000).unwrap();
        assert_eq!(
            state,
            LocalSchemaState::Current {
                version: LOCAL_SCHEMA_LATEST_VERSION
            }
        );
        ensure_all_client_tables(&mut reopened, now_ms + 2000).unwrap();
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn step_15_refusal_and_obsolete_columns_roll_back_cleanly() {
    let max_ledger_version = |conn: &mut NativeSqliteConnection| {
        conn.exec(&SqlQuery {
            sql: "SELECT max(version) AS v FROM local_schema_migrations".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap()
        .rows[0]
            .columns
            .get("v")
            .cloned()
    };

    // 1. Step 15 refusal rolls back the entire savepoint.
    {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        let prefix_v14 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..13];
        let _ = migrate_local_schema_subset(&mut conn, prefix_v14, 500, |_| Ok(())).unwrap();
        exec_plain(
            &mut conn,
            r#"CREATE TABLE "document_history_updates" (
                "id" TEXT PRIMARY KEY NOT NULL, "source_version_vector" TEXT
            )"#,
        );
        exec_plain(
            &mut conn,
            r#"INSERT INTO "document_history_updates" VALUES ('u1', '{"peer":1}')"#,
        );
        let err = migrate_local_schema(&mut conn, 1000).unwrap_err();
        assert!(matches!(
            err,
            SchemaError::MigrationStepFailed { version: 15, .. }
        ));
        assert_eq!(max_ledger_version(&mut conn), Some(SqlValue::Integer(14)));
    }

    // 2. Obsolete document_history_updates missing `update_id` fails before ledger advances.
    {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        exec_plain(
            &mut conn,
            tearleads_client::schema::LOCAL_SCHEMA_MIGRATIONS_DDL,
        );
        exec_plain(
            &mut conn,
            r#"INSERT INTO "local_schema_migrations" VALUES (1, 'baseline', 0)"#,
        );
        exec_plain(
            &mut conn,
            r#"CREATE TABLE "document_history_updates" ("id" TEXT PRIMARY KEY NOT NULL)"#,
        );
        let doc_updates = find_table("document_history_updates").unwrap();
        let err = ensure_tables(&mut conn, &[doc_updates], 1000).unwrap_err();
        assert!(matches!(
            err,
            SchemaError::ObsoleteTable { ref table, ref missing_column }
            if table == "document_history_updates" && missing_column == "update_id"
        ));
        assert!(
            err.to_string()
                .contains("is obsolete; reset the local database")
        );
        assert_eq!(max_ledger_version(&mut conn), Some(SqlValue::Integer(1)));
    }
}

#[test]
fn behind_and_uppercase_table_migrations() {
    // Behind -> incremental upgrade from v14 -> latest, including v30 blob_thumbnails columns.
    {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        let prefix = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..13];
        let first = migrate_local_schema_subset(&mut conn, prefix, 1000, |_| Ok(())).unwrap();
        assert!(matches!(first, LocalSchemaState::Fresh { .. }));
        exec_plain(
            &mut conn,
            r#"CREATE TABLE "blob_thumbnails" (
                "storage_key" TEXT NOT NULL PRIMARY KEY,
                "status" TEXT NOT NULL,
                "mime_type" TEXT
            )"#,
        );
        exec_plain(
            &mut conn,
            r#"INSERT INTO "blob_thumbnails" (storage_key, status, mime_type)
               VALUES ('legacy-key', 'unrenderable', NULL)"#,
        );
        let second = migrate_local_schema(&mut conn, 2000).unwrap();
        assert!(matches!(
            second,
            LocalSchemaState::Behind { version: 14, .. }
        ));
        assert_eq!(
            migrate_local_schema(&mut conn, 3000).unwrap(),
            LocalSchemaState::Current {
                version: LOCAL_SCHEMA_LATEST_VERSION
            }
        );
        let thumb_cols = table_columns(&mut conn, "blob_thumbnails");
        assert!(thumb_cols.contains(&"renderer_version".to_owned()));
        assert!(thumb_cols.contains(&"attempt_count".to_owned()));
        assert!(thumb_cols.contains(&"next_retry_at_ms".to_owned()));
        let migrated =
            tearleads_client::repos::blob_thumbnails::get_blob_thumbnail(&mut conn, "legacy-key")
                .unwrap()
                .unwrap();
        assert_eq!(migrated.renderer_version, 0);
        assert_eq!(migrated.attempt_count, 0);
        assert_eq!(migrated.next_retry_at_ms, None);
    }

    // Case-insensitive uppercase "DOCUMENTS" table migrates cleanly.
    {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        exec_plain(
            &mut conn,
            tearleads_client::schema::LOCAL_SCHEMA_MIGRATIONS_DDL,
        );
        exec_plain(
            &mut conn,
            r#"INSERT INTO "local_schema_migrations" VALUES (1, 'baseline', 0)"#,
        );
        exec_plain(
            &mut conn,
            r#"CREATE TABLE "DOCUMENTS" (
                app_kind TEXT NOT NULL, local_id TEXT NOT NULL, updated_at TEXT NOT NULL,
                PRIMARY KEY (app_kind, local_id)
            )"#,
        );
        migrate_local_schema(&mut conn, 1000).unwrap();
        let cols = table_columns(&mut conn, "documents");
        assert!(cols.contains(&"peer_salt".to_owned()));
        assert!(cols.contains(&"committed_version".to_owned()));
        assert!(cols.contains(&"restored_from_backup".to_owned()));
        assert!(cols.contains(&"create_target_container_ids".to_owned()));
    }
}

#[test]
fn ahead_diverged_and_non_prefix_migrations() {
    // Ahead (latest + 1) refusal and Diverged (renamed step) refusal.
    {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        ensure_all_client_tables(&mut conn, 1000).unwrap();
        conn.exec(&SqlQuery {
            sql: r#"INSERT INTO "local_schema_migrations" (version, name, applied_at) VALUES (?1, 'future', 2000)"#.to_owned(),
            bindings: vec![SqlValue::Integer(i64::from(LOCAL_SCHEMA_LATEST_VERSION) + 1)],
        })
        .unwrap();
        let err = migrate_local_schema(&mut conn, 3000).unwrap_err();
        assert!(
            matches!(err, SchemaError::Refused(msg) if msg.contains("newer than this app supports"))
        );
    }
    {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        ensure_all_client_tables(&mut conn, 1000).unwrap();
        conn.exec(&SqlQuery {
            sql: r#"UPDATE "local_schema_migrations" SET name = 'foreign_step' WHERE version = 2"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
        let err = migrate_local_schema(&mut conn, 3000).unwrap_err();
        assert!(
            matches!(err, SchemaError::Refused(msg) if msg.contains("does not match this app"))
        );
    }

    // Non-canonical migration subset spec is refused before touching storage.
    {
        use tearleads_client::schema::LocalMigrationSpec;

        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        let bogus = [LocalMigrationSpec {
            version: 2,
            name: "not_the_canonical_step",
        }];
        let err = migrate_local_schema_subset(&mut conn, &bogus, 1000, |_| Ok(())).unwrap_err();
        assert!(matches!(err, SchemaError::InvalidInput(_)));
    }
}

#[test]
fn native_exec_many_prepares_once_and_rolls_back_atomically_inside_savepoint() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    exec_plain(
        &mut conn,
        "CREATE TABLE kv (k TEXT PRIMARY KEY NOT NULL, v INTEGER NOT NULL)",
    );

    assert_eq!(
        conn.exec_many("INSERT INTO kv VALUES (?1, ?2)", &[])
            .unwrap(),
        0
    );

    // Multi-statement SQL must be rejected cleanly by exec_many.
    let multi_err = conn
        .exec_many(
            "INSERT INTO kv VALUES (?1, ?2); DELETE FROM kv",
            &[vec![SqlValue::Text("x".to_owned()), SqlValue::Integer(1)]],
        )
        .unwrap_err();
    assert!(multi_err.to_string().contains("single SQL statement"));

    let rows: Vec<Vec<SqlValue>> = (0..500_i64)
        .map(|i| vec![SqlValue::Text(format!("k-{i:04}")), SqlValue::Integer(i)])
        .collect();
    let affected = with_savepoint(&mut conn, "batch_insert", |tx| {
        Ok(tx.exec_many("INSERT INTO kv (k, v) VALUES (?1, ?2)", &rows)?)
    })
    .unwrap();
    assert_eq!(affected, 500);

    // Read-only SELECT in exec_many AND single exec (SELECT / DDL after DML) report 0 rows_affected.
    let ro_affected = conn
        .exec_many(
            "SELECT v FROM kv WHERE k = ?1",
            &[
                vec![SqlValue::Text("k-0000".to_owned())],
                vec![SqlValue::Text("k-0001".to_owned())],
            ],
        )
        .unwrap();
    assert_eq!(ro_affected, 0);
    let single_select = conn
        .exec(&SqlQuery {
            sql: "SELECT v FROM kv WHERE k = 'k-0000'".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(single_select.rows_affected, 0);
    let single_ddl = conn
        .exec(&SqlQuery {
            sql: "CREATE TABLE ddl_probe (id INTEGER PRIMARY KEY)".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(single_ddl.rows_affected, 0);

    // Conflicting INSERT OR IGNORE and upsert whose DO UPDATE WHERE evaluates false
    // must report 0 rows_affected (the stale-writer fence in repos::documents relies on this).
    let ignored = conn
        .exec(&SqlQuery {
            sql: "INSERT OR IGNORE INTO kv (k, v) VALUES ('k-0000', 999)".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(ignored.rows_affected, 0);
    let fenced_upsert = conn
        .exec(&SqlQuery {
            sql: "INSERT INTO kv (k, v) VALUES ('k-0000', 999) \
                  ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE kv.v > 999"
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(fenced_upsert.rows_affected, 0);

    let conflicting = vec![
        vec![SqlValue::Text("new-key".to_owned()), SqlValue::Integer(1)],
        vec![SqlValue::Text("k-0000".to_owned()), SqlValue::Integer(2)],
    ];
    let err = with_savepoint(&mut conn, "batch_conflict", |tx| {
        let _ = tx.exec_many("INSERT INTO kv (k, v) VALUES (?1, ?2)", &conflicting)?;
        Ok(())
    })
    .unwrap_err();
    assert!(matches!(err, SchemaError::Storage(_)));

    let count = conn
        .exec(&SqlQuery {
            sql: "SELECT count(*) AS n FROM kv".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        count.rows[0].columns.get("n"),
        Some(&SqlValue::Integer(500))
    );
    assert_eq!(client_sdk_tables().len(), 86);
}

#[test]
fn migration_v32_to_v33_creates_organization_policy_directories_and_repo_roundtrips() {
    use tearleads_client::repos::principal_history::{
        OrganizationPolicyDirectoryRow, max_cached_organization_directory_version,
        read_organization_policy_directories_range, write_organization_policy_directories,
    };

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let up_to_v32 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..31];
    assert_eq!(up_to_v32.last().unwrap().version, 32);
    let _ = migrate_local_schema_subset(&mut conn, up_to_v32, 1000, |_| Ok(())).unwrap();
    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert!(matches!(
        state,
        LocalSchemaState::Behind { version: 32, .. }
    ));
    assert_eq!(
        migrate_local_schema(&mut conn, 3000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION
        }
    );

    assert_eq!(
        max_cached_organization_directory_version(&mut conn, "org-1").unwrap(),
        None
    );
    write_organization_policy_directories(
        &mut conn,
        &[
            OrganizationPolicyDirectoryRow {
                organization_id: "org-1".to_owned(),
                version: 1,
                state_hash: "a".repeat(64),
                payload_ciphertext_hash: "1".repeat(64),
                ciphertext: "ct-1".to_owned(),
            },
            OrganizationPolicyDirectoryRow {
                organization_id: "org-1".to_owned(),
                version: 3,
                state_hash: "c".repeat(64),
                payload_ciphertext_hash: "3".repeat(64),
                ciphertext: "ct-3".to_owned(),
            },
            OrganizationPolicyDirectoryRow {
                organization_id: "org-2".to_owned(),
                version: 9,
                state_hash: "d".repeat(64),
                payload_ciphertext_hash: "9".repeat(64),
                ciphertext: "ct-9".to_owned(),
            },
        ],
    )
    .unwrap();
    assert_eq!(
        max_cached_organization_directory_version(&mut conn, "org-1").unwrap(),
        Some(3)
    );
    let range = read_organization_policy_directories_range(&mut conn, "org-1", 1, 3).unwrap();
    assert_eq!(range.len(), 2);
    assert_eq!(range[0].version, 1);
    assert_eq!(range[0].ciphertext, "ct-1");
    assert_eq!(range[1].version, 3);
    assert_eq!(range[1].ciphertext, "ct-3");
    assert_eq!(
        read_organization_policy_directories_range(&mut conn, "org-1", 4, 2).unwrap(),
        Vec::new()
    );
}
