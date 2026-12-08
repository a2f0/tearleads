#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};

use crate::{NativeSqliteConnection, NativeSqliteError, RowMode};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!(
        "tearleads-sqlite-test-{prefix}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn memory_connection_supports_fts5_binds_and_storage_port() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    conn.exec(&SqlQuery {
        sql: "CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)".to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    conn.exec(&SqlQuery {
        sql: "INSERT INTO docs_fts (title, body) VALUES (?, ?)".to_owned(),
        bindings: vec![
            SqlValue::Text("alpha".to_owned()),
            SqlValue::Text("encrypted search works natively".to_owned()),
        ],
    })
    .unwrap();

    let result = conn
        .exec(&SqlQuery {
            sql: "SELECT title FROM docs_fts WHERE docs_fts MATCH ?".to_owned(),
            bindings: vec![SqlValue::Text("natively".to_owned())],
        })
        .unwrap();
    assert_eq!(result.rows.len(), 1);
    assert_eq!(
        result.rows[0].columns.get("title"),
        Some(&SqlValue::Text("alpha".to_owned()))
    );

    let named = conn
        .exec_json(
            "SELECT :greeting AS msg, $count AS n",
            Some(&json!({ "greeting": "hi", "count": 42 })),
            RowMode::Object,
        )
        .unwrap();
    assert_eq!(named, vec![json!({ "msg": "hi", "n": 42 })]);
}

#[test]
fn persistent_connection_encrypts_with_chacha20_page_size_8192_and_refuses_wrong_key() {
    let dir = temp_dir("persist");
    let db_path = dir.join("state.db");
    let path_str = db_path.to_str().unwrap();
    let key = [1_u8; 32];
    let wrong_key = [2_u8; 32];
    let secret = "the quick brown fox keeps a secret";

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        let page_size = conn
            .exec_json("PRAGMA page_size", None, RowMode::Array)
            .unwrap();
        assert_eq!(page_size, vec![json!([8192])]);

        conn.exec_json(
            "CREATE TABLE notes (body TEXT NOT NULL)",
            None,
            RowMode::Array,
        )
        .unwrap();
        conn.exec_json(
            "INSERT INTO notes (body) VALUES (?)",
            Some(&json!([secret])),
            RowMode::Array,
        )
        .unwrap();
    }

    let raw = fs::read(&db_path).unwrap();
    assert!(
        !raw.windows(secret.len()).any(|w| w == secret.as_bytes()),
        "plaintext secret leaked to encrypted database file"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let err = NativeSqliteConnection::open_persistent(path_str, &wrong_key).unwrap_err();
    assert!(matches!(err, NativeSqliteError::NotADatabase { .. }));
    assert_eq!(fs::read(&db_path).unwrap(), raw);

    {
        let mut reopened = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        let rows = reopened
            .exec_json("SELECT body FROM notes", None, RowMode::Object)
            .unwrap();
        assert_eq!(rows, vec![json!({ "body": secret })]);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn persistent_connection_handles_large_schema_rebuild_in_transaction() {
    let dir = temp_dir("schema-rebuild");
    let db_path = dir.join("state.db");
    let path_str = db_path.to_str().unwrap();
    let key = [9_u8; 32];

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        let auto_vacuum = conn
            .exec_json("PRAGMA auto_vacuum", None, RowMode::Array)
            .unwrap();
        assert_eq!(auto_vacuum, vec![json!([0])]);
        conn.exec_json(
            "CREATE TABLE init_t (id INTEGER PRIMARY KEY)",
            None,
            RowMode::Array,
        )
        .unwrap();
        conn.exec_json("BEGIN IMMEDIATE", None, RowMode::Array)
            .unwrap();
        conn.exec_json("DROP TABLE init_t", None, RowMode::Array)
            .unwrap();
        for idx in 0..60 {
            let cols = (0..12)
                .map(|c| format!("col_{c}_long_name TEXT NOT NULL DEFAULT 'val'"))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "CREATE TABLE table_{idx}_with_long_name (id TEXT NOT NULL PRIMARY KEY, {cols})"
            );
            conn.exec_json(&sql, None, RowMode::Array).unwrap();
        }
        conn.exec_json("COMMIT", None, RowMode::Array).unwrap();
        let integrity = conn
            .exec_json("PRAGMA integrity_check", None, RowMode::Object)
            .unwrap();
        assert_eq!(integrity, vec![json!({ "integrity_check": "ok" })]);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn persistent_connection_refuses_temp_files_and_symlinks() {
    let dir = temp_dir("guards");
    let db_path = dir.join("state.db");
    let path_str = db_path.to_str().unwrap();
    let key = [7_u8; 32];

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        conn.exec_json(
            "CREATE TABLE notes (body TEXT NOT NULL)",
            None,
            RowMode::Array,
        )
        .unwrap();
        conn.exec_json(
            "WITH RECURSIVE c(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM c WHERE v < 20000) \
             INSERT INTO notes (body) SELECT 'row-' || v || hex(zeroblob(50)) FROM c",
            None,
            RowMode::Array,
        )
        .unwrap();
        conn.exec_json("PRAGMA cache_size=10", None, RowMode::Array)
            .unwrap();
        conn.exec_json("PRAGMA temp_store=FILE", None, RowMode::Array)
            .unwrap();
        let err = conn
            .exec_json(
                "SELECT count(*) FROM (SELECT body FROM notes ORDER BY body || 'x' DESC)",
                None,
                RowMode::Array,
            )
            .unwrap_err();
        assert!(matches!(err, NativeSqliteError::TempFileRefused { .. }));
    }

    #[cfg(unix)]
    {
        let target = dir.join("elsewhere.db");
        let link = dir.join("link.db");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let err =
            NativeSqliteConnection::open_persistent(link.to_str().unwrap(), &key).unwrap_err();
        assert!(matches!(err, NativeSqliteError::SymlinkRefused { .. }));
        assert!(!target.exists());
    }

    let _ = fs::remove_dir_all(&dir);
}
