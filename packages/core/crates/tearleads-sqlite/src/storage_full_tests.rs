//! Deterministic `SQLITE_FULL` classification tests using `PRAGMA max_page_count`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort as _};

use crate::test_support::temp_dir;
use crate::{NativeSqliteConnection, NativeSqliteError, RowMode};

fn assert_max_page_count_full(conn: &mut NativeSqliteConnection) {
    conn.exec_json(
        "CREATE TABLE fill (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)",
        None,
        RowMode::Array,
    )
    .unwrap();
    conn.exec_json("PRAGMA max_page_count = 4", None, RowMode::Array)
        .unwrap();

    let err = conn
        .exec_json(
            "INSERT INTO fill (id, payload) VALUES (1, zeroblob(65536))",
            None,
            RowMode::Array,
        )
        .unwrap_err();
    assert_eq!(err.kind(), "storage_full");
    assert!(
        matches!(
            &err,
            NativeSqliteError::StorageFull { code, sqlite_message }
                if (*code & 0xff) == 13 && sqlite_message.starts_with("SQLITE_FULL:")
        ),
        "expected NativeSqliteError::StorageFull, got {err:?}"
    );
    let port_err = PortError::from(err);
    assert!(port_err.is_storage_full());

    let port_exec_err = conn
        .exec(&SqlQuery {
            sql: "INSERT INTO fill (id, payload) VALUES (?1, ?2)".to_owned(),
            bindings: vec![SqlValue::Integer(2), SqlValue::Blob(vec![0xAB; 65_536])],
        })
        .unwrap_err();
    assert!(port_exec_err.is_storage_full());
    assert!(
        matches!(port_exec_err, PortError::StorageFull(ref msg) if msg.starts_with("SQLITE_FULL:")),
        "expected PortError::StorageFull, got {port_exec_err:?}"
    );
}

#[test]
fn memory_sqlite_full_from_max_page_count_classifies_as_storage_full() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    assert_max_page_count_full(&mut conn);
}

#[test]
fn persistent_encrypted_sqlite_full_classifies_as_storage_full() {
    let dir = temp_dir("sqlite-full");
    let db_path = dir.join("capped.db");
    let key = [0x33_u8; 32];
    {
        let mut conn =
            NativeSqliteConnection::open_persistent(db_path.to_str().unwrap(), &key).unwrap();
        assert_max_page_count_full(&mut conn);
        let rows = conn
            .exec_json("SELECT count(*) FROM fill", None, RowMode::Array)
            .unwrap();
        assert_eq!(rows, vec![json!([0])]);
    }
    let _ = fs::remove_dir_all(&dir);
}
