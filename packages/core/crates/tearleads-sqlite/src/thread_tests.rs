#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};

use crate::test_support::temp_dir;
use crate::{NativeSqliteConnection, RowMode, ffi};

/// Whether SQLite holds a mutex for `conn`, which it must not.
#[allow(unsafe_code)]
fn has_sqlite_mutex(conn: &NativeSqliteConnection) -> bool {
    // SAFETY: `raw_db` returned an open connection handle, and the call only
    // reads a pointer from it.
    !unsafe { ffi::sqlite3_db_mutex(conn.raw_db().unwrap()) }.is_null()
}

#[test]
fn both_open_paths_open_without_a_connection_mutex() {
    let memory = NativeSqliteConnection::open_memory().unwrap();
    assert!(!has_sqlite_mutex(&memory));

    let dir = temp_dir("nomutex");
    let path = dir.join("store.sqlite3");
    let mut persistent =
        NativeSqliteConnection::open_persistent(path.to_str().unwrap(), &[3_u8; 32]).unwrap();
    assert!(!has_sqlite_mutex(&persistent));

    // An encrypted on-disk connection moves between threads as well.
    persistent
        .exec_json("CREATE TABLE t (n INTEGER)", None, RowMode::Array)
        .unwrap();
    let mut persistent = thread::spawn(move || {
        persistent
            .exec_json("INSERT INTO t VALUES (1), (2)", None, RowMode::Array)
            .unwrap();
        persistent
    })
    .join()
    .unwrap();
    let rows = persistent
        .exec_json("SELECT count(*) FROM t", None, RowMode::Array)
        .unwrap();
    assert_eq!(rows, vec![json!([2])]);
    drop(persistent);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn connection_without_sqlite_mutex_moves_between_threads_and_is_shared_under_a_lock() {
    // Moved: opened here, used on another thread, and used here again.
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    conn.exec_json("CREATE TABLE t (n INTEGER)", None, RowMode::Array)
        .unwrap();
    let mut conn = thread::spawn(move || {
        conn.exec_json("INSERT INTO t VALUES (1)", None, RowMode::Array)
            .unwrap();
        conn
    })
    .join()
    .unwrap();
    conn.exec_json("INSERT INTO t VALUES (2)", None, RowMode::Array)
        .unwrap();

    // Shared: as the native C ABI does, behind a lock. Eight threads run
    // cached and uncached statements against one connection.
    let shared = Arc::new(Mutex::new(conn));
    let workers: Vec<_> = (0..8_i64)
        .map(|worker| {
            let shared = Arc::clone(&shared);
            thread::spawn(move || {
                for step in 0..200_i64 {
                    let mut conn = shared.lock().unwrap();
                    conn.exec(&SqlQuery {
                        sql: "INSERT INTO t VALUES (?)".to_owned(),
                        bindings: vec![SqlValue::Integer(1000 + worker * 1000 + step)],
                    })
                    .unwrap();
                    let seen = conn
                        .exec_json("SELECT count(*) FROM t; -- uncached", None, RowMode::Array)
                        .unwrap();
                    assert_eq!(seen.len(), 1);
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    let mut conn = shared.lock().unwrap();
    let total = conn
        .exec_json(
            "SELECT count(*), count(DISTINCT n) FROM t",
            None,
            RowMode::Array,
        )
        .unwrap();
    assert_eq!(total, vec![json!([1602, 1602])]);
}
