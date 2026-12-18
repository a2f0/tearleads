//! Workspace-layer benchmarks: Protobuf RPC dispatch (`tearleads-ffi`), client
//! capability evaluation (`tearleads-client`), `ViewModel` slice sessions
//! (`tearleads-viewmodels`), and native `SQLite3MultipleCiphers` (`tearleads-sqlite`).

use std::hint::black_box;

use serde_json::json;
use tearleads_client::capabilities::{
    HostCapabilities, KeyMaterialStorage, StorageBackend, TargetPlatform, evaluate_capabilities,
};
use tearleads_client::ports::BulkCryptoBackend;
use tearleads_ffi::dispatch_bytes;
use tearleads_proto::Message as _;
use tearleads_proto::client::v1::{
    BulkCryptoBackend as ProtoBulkCryptoBackend, EvaluateCapabilitiesRequest, HostCapabilityMatrix,
    KeyMaterialStorage as ProtoKeyMaterialStorage, StorageBackend as ProtoStorageBackend,
    TargetPlatform as ProtoTargetPlatform,
};
use tearleads_proto::v1::{PingRequest, RpcRequest, RpcResponse, Sha256Request, rpc_response};
use tearleads_proto::viewmodels::v1::{
    CreateViewModelSessionRequest, CreateViewModelSessionResponse, SliceId as ProtoSliceId,
    TouchSlicesRequest,
};
use tearleads_sqlite::{NativeSqliteConnection, RowMode};
use tearleads_viewmodels::slice::SliceId;
use tearleads_viewmodels::store::ViewModelSession;

use crate::bench_case::{BenchCase, BenchCaseMeta, BenchSuiteGroup, SuiteBuilder};

/// Protobuf wire tag for `RpcResponse.payload` (field 1, length-delimited = `(1 << 3) | 2`).
const RPC_RESPONSE_PAYLOAD_TAG: u8 = 0x0a;

const RPC_CASES: &[BenchCaseMeta] = &[
    BenchCaseMeta {
        id: "rpc.ping",
        iterations: 5_000,
    },
    BenchCaseMeta {
        id: "rpc.sha256-32b",
        iterations: 2_000,
    },
    BenchCaseMeta {
        id: "rpc.evaluate-capabilities",
        iterations: 2_000,
    },
    BenchCaseMeta {
        id: "rpc.viewmodel-touch-slices",
        iterations: 2_000,
    },
];

const CLIENT_CASES: &[BenchCaseMeta] = &[BenchCaseMeta {
    id: "client.evaluate-capabilities",
    iterations: 10_000,
}];

const VIEWMODEL_CASES: &[BenchCaseMeta] = &[BenchCaseMeta {
    id: "viewmodels.touch-slices",
    iterations: 10_000,
}];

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

fn encode_rpc<Req: tearleads_proto::Message>(method: &str, request: &Req) -> Vec<u8> {
    RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    }
    .encode_to_vec()
}

fn assert_rpc_payload(response_bytes: &[u8]) -> Result<(), String> {
    if response_bytes.first() == Some(&RPC_RESPONSE_PAYLOAD_TAG) {
        return Ok(());
    }
    let decoded = RpcResponse::decode(response_bytes)
        .map_err(|err| format!("invalid RpcResponse bytes: {err}"))?;
    Err(format!("expected RpcResponse payload, got {decoded:?}"))
}

fn push_rpc_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let ping_req = encode_rpc(
        "tearleads.core.v1.CoreService/Ping",
        &PingRequest {
            message: "bench".to_owned(),
        },
    );
    cases.push(BenchCase::new("rpc.ping", "rpc", 5_000, move || {
        let out = dispatch_bytes(black_box(&ping_req));
        assert_rpc_payload(black_box(&out))
    }));

    let sha_req = encode_rpc(
        "tearleads.core.v1.HashService/Sha256",
        &Sha256Request {
            data: vec![7_u8; 32],
        },
    );
    cases.push(BenchCase::new("rpc.sha256-32b", "rpc", 2_000, move || {
        let out = dispatch_bytes(black_box(&sha_req));
        assert_rpc_payload(black_box(&out))
    }));

    let cap_req = encode_rpc(
        "tearleads.client.v1.ClientEngineService/EvaluateCapabilities",
        &EvaluateCapabilitiesRequest {
            capabilities: Some(HostCapabilityMatrix {
                target_platform: ProtoTargetPlatform::Native.into(),
                storage_backend: ProtoStorageBackend::NativeSqlite.into(),
                bulk_crypto_backend: ProtoBulkCryptoBackend::NativeRust.into(),
                key_material_storage: ProtoKeyMaterialStorage::NativeKeychain.into(),
                ..HostCapabilityMatrix::default()
            }),
        },
    );
    cases.push(BenchCase::new(
        "rpc.evaluate-capabilities",
        "rpc",
        2_000,
        move || {
            let out = dispatch_bytes(black_box(&cap_req));
            assert_rpc_payload(black_box(&out))
        },
    ));

    let scope_key = "tearleads-bench-vm-scope".to_owned();
    let create_req = encode_rpc(
        "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
        &CreateViewModelSessionRequest {
            scope_key: scope_key.clone(),
        },
    );
    let created_raw = dispatch_bytes(&create_req);
    let created_envelope = RpcResponse::decode(created_raw.as_slice())
        .map_err(|err| format!("decode create session envelope: {err}"))?;
    let session_id = match &created_envelope.result {
        Some(rpc_response::Result::Payload(bytes)) => {
            CreateViewModelSessionResponse::decode(bytes.as_slice())
                .map_err(|err| format!("decode create session payload: {err}"))?
                .session_id
        }
        other => return Err(format!("unexpected create session response: {other:?}")),
    };
    let touch_req = encode_rpc(
        "tearleads.viewmodels.v1.ViewModelService/TouchSlices",
        &TouchSlicesRequest {
            session_id,
            scope_key,
            slices: vec![
                ProtoSliceId::SyncQueues.into(),
                ProtoSliceId::Explorer.into(),
                ProtoSliceId::SyncQueues.into(),
            ],
        },
    );
    cases.push(BenchCase::new(
        "rpc.viewmodel-touch-slices",
        "rpc",
        2_000,
        move || {
            let out = dispatch_bytes(black_box(&touch_req));
            assert_rpc_payload(black_box(&out))
        },
    ));
    Ok(())
}

fn push_client_cases(cases: &mut Vec<BenchCase>) {
    let cap_matrix = HostCapabilities {
        target_platform: TargetPlatform::Native,
        storage_backend: Some(StorageBackend::NativeSqlite),
        bulk_crypto_backend: Some(BulkCryptoBackend::NativeRust),
        key_material_storage: Some(KeyMaterialStorage::NativeKeychain),
        reuse_database_worker: false,
        persistent_storage: true,
        file_saver: true,
        file_viewer: true,
        password_keychain: true,
        scanner: false,
        #[cfg(feature = "billing")]
        purchases: false,
        #[cfg(feature = "billing")]
        direct_checkout: false,
        printing_enabled: false,
        native_cache_clear: true,
    };
    cases.push(BenchCase::new(
        "client.evaluate-capabilities",
        "client",
        10_000,
        move || {
            let eval = evaluate_capabilities(black_box(&cap_matrix));
            if !black_box(eval.valid) {
                return Err("evaluate_capabilities reported invalid native matrix".to_owned());
            }
            Ok(())
        },
    ));
}

fn push_viewmodel_cases(cases: &mut Vec<BenchCase>) {
    let mut session = ViewModelSession::new(1, "bench-direct".to_owned());
    let slices = [SliceId::SyncQueues, SliceId::Explorer, SliceId::SyncQueues];
    cases.push(BenchCase::new(
        "viewmodels.touch-slices",
        "viewmodels",
        10_000,
        move || {
            let dirty = session.mark_dirty(black_box(&slices));
            if black_box(dirty.len()) != 2 {
                return Err(format!("expected 2 dirty slices, got {}", dirty.len()));
            }
            Ok(())
        },
    ));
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

/// Returns lazy suite descriptors for RPC dispatch, client-engine, `ViewModel`,
/// and native SQLite benchmarks.
#[must_use]
pub(crate) fn workspace_suite_groups() -> Vec<BenchSuiteGroup> {
    vec![
        BenchSuiteGroup {
            suite: "rpc",
            cases: RPC_CASES,
            builder: SuiteBuilder::Fallible(push_rpc_cases),
        },
        BenchSuiteGroup {
            suite: "client",
            cases: CLIENT_CASES,
            builder: SuiteBuilder::Infallible(push_client_cases),
        },
        BenchSuiteGroup {
            suite: "viewmodels",
            cases: VIEWMODEL_CASES,
            builder: SuiteBuilder::Infallible(push_viewmodel_cases),
        },
        BenchSuiteGroup {
            suite: "sqlite",
            cases: SQLITE_CASES,
            builder: SuiteBuilder::Fallible(push_sqlite_cases),
        },
    ]
}
