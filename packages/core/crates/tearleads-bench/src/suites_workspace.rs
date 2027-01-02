//! Workspace-layer benchmarks: Protobuf RPC dispatch (`tearleads-ffi`) and
//! native `SQLite3MultipleCiphers` (`tearleads-sqlite`).

use std::hint::black_box;

use serde_json::json;
use tearleads_ffi::dispatch_bytes;
use tearleads_proto::encode_rpc_request;
use tearleads_proto::v1::{PingRequest, Sha256Request};
use tearleads_sqlite::{NativeSqliteConnection, RowMode};

use crate::bench_case::{BenchCase, BenchCaseMeta, BenchSuiteGroup, SuiteBuilder};
use crate::rpc_envelope::expect_payload;

const RPC_CASES: &[BenchCaseMeta] = &[
    BenchCaseMeta {
        id: "rpc.ping",
        iterations: 5_000,
    },
    BenchCaseMeta {
        id: "rpc.sha256-32b",
        iterations: 2_000,
    },
];

const SQLITE_CASES: &[BenchCaseMeta] = &[
    BenchCaseMeta {
        id: "sqlite.memory-select-100-object",
        iterations: 100,
    },
    BenchCaseMeta {
        id: "sqlite.memory-select-100-array",
        iterations: 100,
    },
    BenchCaseMeta {
        id: "sqlite.memory-fts5-query",
        iterations: 200,
    },
    BenchCaseMeta {
        id: "sqlite.memory-insert-100",
        iterations: 25,
    },
];

fn push_rpc_cases(cases: &mut Vec<BenchCase>) {
    let ping_req = encode_rpc_request(
        "tearleads.core.v1.CoreService/Ping",
        &PingRequest {
            message: "bench".to_owned(),
        },
    );
    cases.push(BenchCase::new("rpc.ping", "rpc", 5_000, move || {
        let out = dispatch_bytes(black_box(&ping_req));
        expect_payload(black_box(&out))
    }));

    let sha_req = encode_rpc_request(
        "tearleads.core.v1.HashService/Sha256",
        &Sha256Request {
            data: vec![7_u8; 32],
        },
    );
    cases.push(BenchCase::new("rpc.sha256-32b", "rpc", 2_000, move || {
        let out = dispatch_bytes(black_box(&sha_req));
        expect_payload(black_box(&out))
    }));
}

fn seed_sqlite_fixture() -> Result<NativeSqliteConnection, String> {
    let mut conn = NativeSqliteConnection::open_memory()
        .map_err(|err| format!("open_memory sqlite failed: {err}"))?;
    let _ = conn
        .exec_json(
            "CREATE TABLE docs (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, title TEXT NOT NULL, updated_at INTEGER NOT NULL); \
             CREATE VIRTUAL TABLE docs_fts USING fts5(id UNINDEXED, title, body); \
             BEGIN;",
            None,
            RowMode::Array,
        )
        .map_err(|err| format!("sqlite schema setup failed: {err}"))?;
    for idx in 0..100_i64 {
        let doc_id = format!("doc-{idx:04}");
        let folder_id = format!("folder-{}", idx % 10);
        let title = format!("Quarterly engineering note {idx}");
        let body = format!(
            "Rust core profiling benchmark document {idx} covering SQLite FTS5 search and sync"
        );
        let bind_doc = json!([doc_id, folder_id, title, 1_700_000_000_i64 + idx]);
        let _ = conn
            .exec_json(
                "INSERT INTO docs (id, folder_id, title, updated_at) VALUES (?1, ?2, ?3, ?4)",
                Some(&bind_doc),
                RowMode::Array,
            )
            .map_err(|err| format!("sqlite seed doc failed: {err}"))?;
        let bind_fts = json!([doc_id, title, body]);
        let _ = conn
            .exec_json(
                "INSERT INTO docs_fts (id, title, body) VALUES (?1, ?2, ?3)",
                Some(&bind_fts),
                RowMode::Array,
            )
            .map_err(|err| format!("sqlite seed fts failed: {err}"))?;
    }
    let _ = conn
        .exec_json("COMMIT;", None, RowMode::Array)
        .map_err(|err| format!("sqlite seed commit failed: {err}"))?;
    Ok(conn)
}

fn push_sqlite_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let mut conn_obj = seed_sqlite_fixture()?;
    cases.push(BenchCase::new(
        "sqlite.memory-select-100-object",
        "sqlite",
        100,
        move || {
            let rows = conn_obj
                .exec_json(
                    "SELECT id, folder_id, title, updated_at FROM docs ORDER BY updated_at DESC",
                    None,
                    RowMode::Object,
                )
                .map_err(|err| err.to_string())?;
            if black_box(rows.len()) != 100 {
                return Err(format!("expected 100 object rows, got {}", rows.len()));
            }
            Ok(())
        },
    ));

    let mut conn_arr = seed_sqlite_fixture()?;
    cases.push(BenchCase::new(
        "sqlite.memory-select-100-array",
        "sqlite",
        100,
        move || {
            let rows = conn_arr
                .exec_json(
                    "SELECT id, folder_id, title, updated_at FROM docs ORDER BY updated_at DESC",
                    None,
                    RowMode::Array,
                )
                .map_err(|err| err.to_string())?;
            if black_box(rows.len()) != 100 {
                return Err(format!("expected 100 array rows, got {}", rows.len()));
            }
            Ok(())
        },
    ));

    let mut conn_fts = seed_sqlite_fixture()?;
    let fts_bind = json!(["profiling AND sqlite"]);
    cases.push(BenchCase::new(
        "sqlite.memory-fts5-query",
        "sqlite",
        200,
        move || {
            let rows = conn_fts
                .exec_json(
                    "SELECT id, title, bm25(docs_fts) AS rank FROM docs_fts WHERE docs_fts MATCH ?1 ORDER BY rank LIMIT 20",
                    Some(&fts_bind),
                    RowMode::Object,
                )
                .map_err(|err| err.to_string())?;
            if black_box(rows.len()) != 20 {
                return Err(format!("expected 20 fts5 rows, got {}", rows.len()));
            }
            Ok(())
        },
    ));

    let mut conn_write = NativeSqliteConnection::open_memory()
        .map_err(|err| format!("open_memory write sqlite failed: {err}"))?;
    let _ = conn_write
        .exec_json(
            "CREATE TABLE scratch (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);",
            None,
            RowMode::Array,
        )
        .map_err(|err| format!("sqlite write schema setup failed: {err}"))?;
    cases.push(BenchCase::new(
        "sqlite.memory-insert-100",
        "sqlite",
        25,
        move || {
            let _ = conn_write
                .exec_json("BEGIN; DELETE FROM scratch;", None, RowMode::Array)
                .map_err(|err| err.to_string())?;
            for i in 0..100_i64 {
                let bind = json!([i, "payload-row"]);
                let _ = black_box(
                    conn_write
                        .exec_json(
                            "INSERT INTO scratch (id, payload) VALUES (?1, ?2)",
                            Some(&bind),
                            RowMode::Array,
                        )
                        .map_err(|err| err.to_string())?,
                );
            }
            let _ = conn_write
                .exec_json("COMMIT;", None, RowMode::Array)
                .map_err(|err| err.to_string())?;
            Ok(())
        },
    ));
    Ok(())
}

/// Returns lazy suite descriptors for RPC dispatch and native SQLite benchmarks.
#[must_use]
pub(crate) fn workspace_suite_groups() -> Vec<BenchSuiteGroup> {
    vec![
        BenchSuiteGroup {
            suite: "rpc",
            cases: RPC_CASES,
            builder: SuiteBuilder::Infallible(push_rpc_cases),
        },
        BenchSuiteGroup {
            suite: "sqlite",
            cases: SQLITE_CASES,
            builder: SuiteBuilder::Fallible(push_sqlite_cases),
        },
    ]
}
