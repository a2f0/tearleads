#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Cross-version `ChaCha20` compatibility regression tests using real 2-page
//! (16 KiB) databases encrypted by earlier `SQLite3MultipleCiphers` releases:
//! WASM 2.6.1 / `SQLite` 3.54.0 and native 2.7.1 / `SQLite` 3.54.1
//! (`PRAGMA cipher='chacha20'`, 32-byte key `[0x2a; 32]`, default page size
//! 8192, `journal_mode=DELETE`). Keep both when upgrading, and add one written
//! by the version being replaced.

use std::ffi::CString;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;

use crate::guard::tearleads_sqlite_path_guard;
use crate::{NativeSqliteConnection, NativeSqliteError, RowMode};

const WASM_SQLITE3MC_261_PAGE_1_B64: &str = include_str!("fixtures/wasm261-page1.b64");
const WASM_SQLITE3MC_261_PAGE_2_B64: &str = include_str!("fixtures/wasm261-page2.b64");
const NATIVE_SQLITE3MC_271_PAGE_1_B64: &str = include_str!("fixtures/native271-page1.b64");
const NATIVE_SQLITE3MC_271_PAGE_2_B64: &str = include_str!("fixtures/native271-page2.b64");

fn decode_base64(input: &str) -> Vec<u8> {
    fn val(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks(4) {
        let a = val(chunk[0]).unwrap();
        let b = val(chunk[1]).unwrap();
        out.push((a << 2) | (b >> 4));
        if chunk.len() > 2 && chunk[2] != b'=' {
            let c = val(chunk[2]).unwrap();
            out.push((b << 4) | (c >> 2));
            if chunk.len() > 3 && chunk[3] != b'=' {
                let d = val(chunk[3]).unwrap();
                out.push((c << 6) | d);
            }
        }
    }
    out
}

#[test]
fn native_sqlite3mc_opens_and_appends_database_written_by_wasm_261() {
    assert_opens_and_appends(
        "wasm261",
        [WASM_SQLITE3MC_261_PAGE_1_B64, WASM_SQLITE3MC_261_PAGE_2_B64],
        "written-by-wasm-sqlite3mc-2.6.1",
    );
}

#[test]
fn native_sqlite3mc_opens_and_appends_database_written_by_native_271() {
    assert_opens_and_appends(
        "native271",
        [
            NATIVE_SQLITE3MC_271_PAGE_1_B64,
            NATIVE_SQLITE3MC_271_PAGE_2_B64,
        ],
        "written-by-native-sqlite3mc-2.7.1",
    );
}

fn assert_opens_and_appends(name: &str, pages: [&str; 2], written: &str) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!(
        "tearleads-sqlite-compat-{name}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("store.db");
    let raw = pages.map(decode_base64).concat();
    assert_eq!(raw.len(), 16_384);
    fs::write(&db_path, &raw).unwrap();

    let key = [0x2a_u8; 32];
    let wrong_key = [0x2b_u8; 32];
    let path_str = db_path.to_str().unwrap();

    let err = NativeSqliteConnection::open_persistent(path_str, &wrong_key).unwrap_err();
    assert!(matches!(err, NativeSqliteError::NotADatabase { .. }));

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        assert_eq!(
            conn.exec_json("PRAGMA page_size", None, RowMode::Array)
                .unwrap(),
            vec![json!([8192])]
        );
        assert_eq!(
            conn.exec_json("PRAGMA auto_vacuum", None, RowMode::Array)
                .unwrap(),
            vec![json!([0])]
        );
        assert_eq!(
            conn.exec_json("PRAGMA integrity_check", None, RowMode::Object)
                .unwrap(),
            vec![json!({ "integrity_check": "ok" })]
        );
        assert_eq!(
            conn.exec_json(
                "SELECT id, body FROM notes ORDER BY id",
                None,
                RowMode::Object
            )
            .unwrap(),
            vec![json!({ "id": 1, "body": written })]
        );

        let opts = conn
            .exec_json("PRAGMA compile_options", None, RowMode::Array)
            .unwrap();
        let has_disable_dirsync = opts.iter().any(|row| {
            row.as_array()
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                == Some("DISABLE_DIRSYNC")
        });
        assert!(
            !has_disable_dirsync,
            "native Unix VFS directory sync must remain enabled for rollback journal durability"
        );

        conn.exec_json(
            "INSERT INTO notes (id, body) VALUES (?, ?)",
            Some(&json!([2, "appended-by-native-sqlite3mc-2.8.0"])),
            RowMode::Array,
        )
        .unwrap();
    }

    {
        let mut reopened = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        assert_eq!(
            reopened
                .exec_json(
                    "SELECT id, body FROM notes ORDER BY id",
                    None,
                    RowMode::Object
                )
                .unwrap(),
            vec![
                json!({ "id": 1, "body": written }),
                json!({ "id": 2, "body": "appended-by-native-sqlite3mc-2.8.0" }),
            ]
        );
        assert_eq!(
            reopened
                .exec_json("PRAGMA integrity_check", None, RowMode::Object)
                .unwrap(),
            vec![json!({ "integrity_check": "ok" })]
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn path_guard_fails_closed_for_unregistered_path() {
    let unknown = CString::new("/tmp/tearleads-unregistered-store.db").unwrap();
    assert_ne!(tearleads_sqlite_path_guard(unknown.as_ptr()), 0);
}
