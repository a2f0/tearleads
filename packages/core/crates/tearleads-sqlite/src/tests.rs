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

    let unknown_bind = conn
        .exec_json(
            "SELECT :greeting AS msg",
            Some(&json!({ "typo": "hi" })),
            RowMode::Object,
        )
        .unwrap_err();
    assert!(matches!(unknown_bind, NativeSqliteError::InvalidInput(_)));

    let blob_err = conn
        .exec_json("SELECT zeroblob(4)", None, RowMode::Array)
        .unwrap_err();
    assert!(matches!(blob_err, NativeSqliteError::InvalidInput(_)));

    let unsafe_int = conn
        .exec_json("SELECT 9007199254740992", None, RowMode::Array)
        .unwrap_err();
    assert!(matches!(unsafe_int, NativeSqliteError::InvalidInput(_)));

    // Even in-memory databases use our refusing VFS so `PRAGMA temp_store=FILE`
    // cannot spill plaintext sort buffers onto disk.
    conn.exec_json(
        "CREATE TABLE big (body TEXT NOT NULL)",
        None,
        RowMode::Array,
    )
    .unwrap();
    conn.exec_json(
        "WITH RECURSIVE c(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM c WHERE v < 20000) \
         INSERT INTO big (body) SELECT 'row-' || v || hex(zeroblob(50)) FROM c",
        None,
        RowMode::Array,
    )
    .unwrap();
    conn.exec_json("PRAGMA cache_size=10", None, RowMode::Array)
        .unwrap();
    conn.exec_json("PRAGMA temp_store=FILE", None, RowMode::Array)
        .unwrap();
    let temp_err = conn
        .exec_json(
            "SELECT count(*) FROM (SELECT body FROM big ORDER BY body || 'x' DESC)",
            None,
            RowMode::Array,
        )
        .unwrap_err();
    assert!(matches!(
        temp_err,
        NativeSqliteError::TempFileRefused { .. }
    ));
}

#[test]
fn persistent_connection_rejects_duplicate_open_and_preserves_journal_sync_order() {
    use std::ffi::{CStr, c_char};
    use std::sync::{Mutex, OnceLock};

    static SYNCED: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    #[allow(unsafe_code)]
    extern "C" fn record_sync(path_ptr: *const c_char) {
        if path_ptr.is_null() {
            return;
        }
        let path = unsafe { CStr::from_ptr(path_ptr) }
            .to_string_lossy()
            .into_owned();
        if let Ok(mut list) = SYNCED.get_or_init(|| Mutex::new(Vec::new())).lock() {
            list.push(path);
        }
    }

    let dir = temp_dir("dup-and-sync");
    let db_path = dir.join("state.db");
    let path_str = db_path.to_str().unwrap();
    let key = [13_u8; 32];

    let mut first = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
    let dup_err = NativeSqliteConnection::open_persistent(path_str, &key).unwrap_err();
    assert!(
        matches!(dup_err, NativeSqliteError::InvalidInput(ref msg) if msg.contains("already open in this process"))
    );

    first
        .exec_json("CREATE TABLE notes (body TEXT)", None, RowMode::Array)
        .unwrap();
    first
        .exec_json("INSERT INTO notes VALUES ('first')", None, RowMode::Array)
        .unwrap();

    if let Ok(mut list) = SYNCED.get_or_init(|| Mutex::new(Vec::new())).lock() {
        list.clear();
    }
    #[allow(unsafe_code)]
    unsafe {
        crate::ffi::tearleads_sqlite_set_sync_observer(Some(record_sync));
    }
    first
        .exec_json("UPDATE notes SET body = 'second'", None, RowMode::Array)
        .unwrap();
    #[allow(unsafe_code)]
    unsafe {
        crate::ffi::tearleads_sqlite_set_sync_observer(None);
    }

    let recorded = SYNCED.get().unwrap().lock().unwrap().clone();
    let journal_pos = recorded
        .iter()
        .position(|p| p.ends_with("state.db-journal"));
    let db_pos = recorded.iter().rposition(|p| p.ends_with("state.db"));
    assert!(
        matches!((journal_pos, db_pos), (Some(j), Some(d)) if j < d),
        "expected rollback journal sync before database sync, got: {recorded:?}"
    );

    drop(first);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn write_guard_aborts_mid_statement_and_returns_lock_lost() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = temp_dir("guard");
    let db_path = dir.join("state.db");
    let path_str = db_path.to_str().unwrap();
    let key = [11_u8; 32];

    let allow_until = Arc::new(AtomicUsize::new(usize::MAX));
    let calls = Arc::new(AtomicUsize::new(0));
    let guard_allow = Arc::clone(&allow_until);
    let guard_calls = Arc::clone(&calls);

    let write_guard: crate::WriteGuard = Arc::new(move || {
        let n = guard_calls.fetch_add(1, Ordering::SeqCst);
        if n >= guard_allow.load(Ordering::SeqCst) {
            Err("lost the lock".to_owned())
        } else {
            Ok(())
        }
    });
    let mut conn =
        NativeSqliteConnection::open_persistent_with_guard(path_str, &key, Some(&write_guard))
            .unwrap();

    conn.exec_json(
        "CREATE TABLE notes (body TEXT NOT NULL)",
        None,
        RowMode::Array,
    )
    .unwrap();
    conn.exec_json(
        "INSERT INTO notes (body) VALUES ('kept')",
        None,
        RowMode::Array,
    )
    .unwrap();
    conn.exec_json("PRAGMA cache_size=5", None, RowMode::Array)
        .unwrap();

    // Allow lock acquisition and journal creation, then fail mid-statement as
    // dirty pages spill to disk through `xWrite`.
    let current = calls.load(Ordering::SeqCst);
    allow_until.store(current + 5, Ordering::SeqCst);

    let err = conn
        .exec_json(
            "WITH RECURSIVE c(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM c WHERE v < 2000) \
             INSERT INTO notes (body) SELECT 'row-' || v || hex(zeroblob(40)) FROM c",
            None,
            RowMode::Array,
        )
        .unwrap_err();
    assert!(
        matches!(err, NativeSqliteError::LockLost { ref sqlite_message } if sqlite_message.contains("SQLITE_IOERR")),
        "unexpected error: {err:?}"
    );
    assert!(calls.load(Ordering::SeqCst) > current + 5);

    // Re-allow lock and confirm the aborted write never committed.
    allow_until.store(usize::MAX, Ordering::SeqCst);
    let rows = conn
        .exec_json("SELECT body FROM notes", None, RowMode::Object)
        .unwrap();
    assert_eq!(rows, vec![json!({ "body": "kept" })]);

    drop(conn);
    let _ = fs::remove_dir_all(&dir);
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

#[test]
fn storage_session_runs_atomically_over_persistent_encrypted_native_sqlite() {
    use tearleads_client::storage::{CheckpointEntry, StorageCommand, StorageSession};

    let dir = temp_dir("storage-session");
    let db_path = dir.join("engine.db");
    let path_str = db_path.to_str().unwrap();
    let key = [42_u8; 32];

    let entries: Vec<CheckpointEntry> = (0..100_i64)
        .map(|i| CheckpointEntry {
            key: format!("scope/cp-{i:03}"),
            value_text: format!("payload-{i}"),
            version: i + 1,
            updated_at_ms: 1_700_000_000_000 + i,
        })
        .collect();

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        let mut session = StorageSession::new(1, "native-scope".to_owned());

        let init_out = session
            .execute_on_storage_port(&mut conn, StorageCommand::EnsureEngineSchema)
            .unwrap();
        assert_eq!(init_out.revision, 1);
        assert_eq!(init_out.snapshot.total_count, 0);

        let batch_out = session
            .execute_on_storage_port(
                &mut conn,
                StorageCommand::UpsertCheckpointsBatch {
                    entries: entries.clone(),
                },
            )
            .unwrap();
        assert_eq!(batch_out.revision, 2);
        assert_eq!(batch_out.snapshot.total_count, 100);
        assert_eq!(batch_out.snapshot.entries, entries);

        // Prefix filter must handle SQL LIKE metacharacters safely.
        let wildcard_entry = CheckpointEntry {
            key: "100%_raw/item".to_owned(),
            value_text: "literal".to_owned(),
            version: 7,
            updated_at_ms: 1_700_000_001_000,
        };
        let _ = session
            .execute_on_storage_port(
                &mut conn,
                StorageCommand::UpsertCheckpointsBatch {
                    entries: vec![wildcard_entry.clone()],
                },
            )
            .unwrap();
        let filtered = session
            .execute_on_storage_port(
                &mut conn,
                StorageCommand::QueryCheckpointsSnapshot {
                    key_prefix: "100%_".to_owned(),
                },
            )
            .unwrap();
        assert_eq!(filtered.revision, 3);
        assert_eq!(filtered.snapshot.entries, vec![wildcard_entry]);
    }

    // Reopen from encrypted disk and verify all 101 rows survived intact.
    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        let mut session = StorageSession::new(2, "native-scope".to_owned());
        let after_reopen = session
            .execute_on_storage_port(
                &mut conn,
                StorageCommand::QueryCheckpointsSnapshot {
                    key_prefix: String::new(),
                },
            )
            .unwrap();
        assert_eq!(after_reopen.revision, 0);
        assert_eq!(after_reopen.snapshot.total_count, 101);

        let after_delete = session
            .execute_on_storage_port(
                &mut conn,
                StorageCommand::DeleteCheckpoint {
                    key: "100%_raw/item".to_owned(),
                },
            )
            .unwrap();
        assert_eq!(after_delete.revision, 1);
        assert_eq!(after_delete.snapshot.total_count, 100);
    }

    let _ = fs::remove_dir_all(&dir);
}
