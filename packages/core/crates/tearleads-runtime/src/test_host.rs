use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::blobs::BlobError;
use tearleads_proto::engine::v1 as pb;
use tearleads_sqlite::NativeSqliteConnection;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
pub(crate) use crate::test_host_proto::{
    SeedFolderNote, assert_proto_cmd_err_tag, assert_proto_err_tag, attachment_input_proto,
    call_proto, call_proto_err, call_proto_raw, delete_document_proto, deliver_http_json_proto,
    find_send_http_effect, get_blob_thumbnail_proto, get_container_proto, install_blob_key_proto,
    last_remote_workflow_result, list_slice_revisions_proto, nullable_fields, read_blob_proto,
    record_blob_thumbnail_proto, save_doc_proto_req, save_document_proto, save_note_proto,
    search_documents_proto, set_container_primary_doc_proto, set_org_sync_pause_proto,
    sync_step_proto, upsert_and_save_note_proto, upsert_container_proto,
    upsert_container_req_proto, write_blob_proto,
};

pub(crate) struct NativeCallbackHost {
    pub(crate) db: RefCell<NativeSqliteConnection>,
    pub(crate) blobs: RefCell<BTreeMap<String, Vec<u8>>>,
    now_ms: Cell<u64>,
    rng_counter: Cell<u64>,
    has_full_disk: Cell<bool>,
    has_full_sql: Cell<bool>,
    has_full_sql_writes: Cell<bool>,
    has_full_release_savepoint: Cell<bool>,
}

impl NativeCallbackHost {
    pub(crate) fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        let conn = NativeSqliteConnection::open_memory()?;
        Ok(Self {
            db: RefCell::new(conn),
            blobs: RefCell::new(BTreeMap::new()),
            now_ms: Cell::new(1_775_044_800_000),
            rng_counter: Cell::new(1),
            has_full_disk: Cell::new(false),
            has_full_sql: Cell::new(false),
            has_full_sql_writes: Cell::new(false),
            has_full_release_savepoint: Cell::new(false),
        })
    }

    pub(crate) fn advance_ms(&self, delta_ms: u64) {
        self.now_ms.set(self.now_ms.get().saturating_add(delta_ms));
    }

    /// Refuses every file from now on.
    pub(crate) fn fill_disk(&self) {
        self.has_full_disk.set(true);
    }

    /// Toggles blob-write `StorageFull` fault injection.
    pub(crate) fn set_disk_full(&self, full: bool) {
        self.has_full_disk.set(full);
    }

    /// Toggles SQL `StorageFull` fault injection for all statements.
    pub(crate) fn set_sql_full(&self, full: bool) {
        self.has_full_sql.set(full);
    }

    /// Toggles SQL `StorageFull` fault injection for mutating statements only
    /// (allowing `SELECT`/`PRAGMA` reads to reach downstream write branches).
    pub(crate) fn set_sql_writes_full(&self, full: bool) {
        self.has_full_sql_writes.set(full);
    }

    /// Toggles `StorageFull` on `RELEASE SAVEPOINT tearleads_remote_wf_step`.
    pub(crate) fn set_release_savepoint_full(&self, full: bool) {
        self.has_full_release_savepoint.set(full);
    }

    /// Makes this host's random bytes differ from those of other hosts.
    pub(crate) fn start_rng_at(&self, counter: u64) {
        self.rng_counter.set(counter);
    }
}

impl EngineHostCallbacks for NativeCallbackHost {
    fn now_ms(&self) -> u64 {
        self.now_ms.get()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        for slot in dst.iter_mut() {
            let next = self
                .rng_counter
                .get()
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            self.rng_counter.set(next);
            *slot = u8::try_from((next >> 33) & 0xFF).unwrap_or(0);
        }
        Ok(())
    }

    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let is_read = {
            let trimmed = query.sql.trim_start();
            trimmed.starts_with("SELECT")
                || trimmed.starts_with("select")
                || trimmed.starts_with("PRAGMA")
                || trimmed.starts_with("pragma")
                || trimmed.starts_with("WITH")
        };
        if self.has_full_sql.get()
            || (self.has_full_sql_writes.get() && !is_read)
            || (self.has_full_release_savepoint.get()
                && query.sql.trim() == "RELEASE SAVEPOINT tearleads_remote_wf_step")
        {
            return Err(PortError::StorageFull(
                "SQLITE_FULL: database or disk is full".to_owned(),
            ));
        }
        self.db.borrow_mut().exec(query)
    }

    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        Ok(self.blobs.borrow().get(storage_key).cloned())
    }

    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        if self.has_full_disk.get() {
            return Err(BlobError::StorageFull("no space left".to_owned()));
        }
        let _ = self
            .blobs
            .borrow_mut()
            .insert(storage_key.to_owned(), bytes.to_vec());
        Ok(())
    }

    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        let _ = self.blobs.borrow_mut().remove(storage_key);
        Ok(())
    }
}

pub(crate) fn call_state_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params }))
        .expect("serialize engine command request");
    let resp_bytes = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp_bytes).expect("engine response is JSON")
}

pub(crate) fn call_state_ok<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_state_raw(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

pub(crate) fn call_state_ok_result<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    call_state_ok(host, state, method, params)["result"].clone()
}

pub(crate) fn call_state_result<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let resp = call_state_raw(host, state, method, params);
    if resp.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(resp
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("command failed")
            .to_owned())
    }
}

pub(crate) fn setup_migrated_host() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().expect("open in-memory test host");
    let mut state = WasmEngineState::new();
    let _: pb::MigrateSchemaResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    )
    .expect("migrateSchema proto RPC");
    (host, state)
}

pub(crate) fn init_sync_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    user_id: &str,
    device_id: &str,
    token: Option<&str>,
) {
    let _: pb::SyncInitResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: None,
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: None,
        },
    )
    .expect("syncInit proto RPC");
    if let Some(tok) = token {
        let _: pb::SyncSetSessionResponse = call_proto(
            host,
            state,
            "tearleads.engine.v1.EngineSyncService/SyncSetSession",
            &pb::SyncSetSessionRequest {
                user_id: user_id.to_owned(),
                token: tok.to_owned(),
                issued_at_ms: 1_775_044_800_000_u64,
                login_ws_ticket: Some(pb::SyncLoginWsTicket {
                    ticket: "ws-1".to_owned(),
                    issued_at_ms: 1_775_044_800_000_u64,
                }),
            },
        )
        .expect("syncSetSession proto RPC");
    }
}

pub(crate) fn setup_sync_host(
    user_id: &str,
    device_id: &str,
    token: Option<&str>,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_migrated_host();
    init_sync_session(&host, &mut state, user_id, device_id, token);
    (host, state)
}

pub(crate) fn json_http_response_params(request_id: u64, status: u16, body: &Value) -> Value {
    let bytes = serde_json::to_vec(body).expect("serialize test HTTP JSON body");
    json!({
        "requestId": request_id,
        "status": status,
        "headers": [{ "name": "content-type", "value": "application/json" }],
        "bodyBase64": encode_canonical_base64(&bytes),
    })
}

pub(crate) fn deliver_json_envelope<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    body: &Value,
) -> Value {
    call_state_ok(
        host,
        state,
        "syncDeliverHttpResponse",
        &json_http_response_params(request_id, status, body),
    )
}

pub(crate) fn deliver_json_result<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    body: &Value,
) -> Value {
    call_state_ok_result(
        host,
        state,
        "syncDeliverHttpResponse",
        &json_http_response_params(request_id, status, body),
    )
}

pub(crate) fn first_send_http_id(val: &Value) -> u64 {
    let eff = val["result"]["effects"]
        .as_array()
        .expect("effects array")
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .expect("expected sendHttp effect");
    if let Some(b64) = eff["bodyBase64"].as_str() {
        let _ = decode_canonical_base64(b64).expect("canonical base64 body");
    }
    eff["requestId"].as_u64().expect("requestId u64")
}

pub(crate) fn slice_rev(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    slice: &str,
) -> u64 {
    let res: pb::ListSliceRevisionsResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &pb::ListSliceRevisionsRequest {},
    )
    .expect("listSliceRevisions proto RPC");
    res.revisions
        .iter()
        .find(|entry| entry.slice == slice)
        .map(|entry| entry.revision)
        .expect("slice revision u64")
}

/// The folders that the explorer finds for `query`, asked for as the app does.
pub(crate) fn explorer_folder_hits(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    query: &str,
) -> Value {
    let snapshot: pb::GetSliceSnapshotResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(pb::get_slice_snapshot_request::Params::Explorer(
                pb::ExplorerSliceParams {
                    organization_id: None,
                    container_id: None,
                    search_query: Some(query.to_owned()),
                    limit: None,
                },
            )),
        },
    )
    .expect("getSliceSnapshot explorer proto RPC");
    let Some(pb::get_slice_snapshot_response::State::Explorer(explorer)) = snapshot.state else {
        panic!("expected explorer slice state");
    };
    Value::Array(
        explorer
            .search_container_ids
            .into_iter()
            .map(Value::String)
            .collect(),
    )
}

/// A host that can fail the statements matching a needle, records every
/// statement it is asked to run, and says whether its SQLite locks per
/// statement.
pub(crate) struct FaultySqlHost {
    pub(crate) inner: NativeCallbackHost,
    pub(crate) fail_matching: Cell<Option<&'static str>>,
    pub(crate) statements: RefCell<Vec<String>>,
    pub(crate) locks_per_statement: Cell<bool>,
}

impl FaultySqlHost {
    pub(crate) fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            inner: NativeCallbackHost::open_memory()?,
            fail_matching: Cell::new(None),
            statements: RefCell::new(Vec::new()),
            locks_per_statement: Cell::new(false),
        })
    }
}

impl EngineHostCallbacks for FaultySqlHost {
    fn locks_per_statement(&self) -> bool {
        self.locks_per_statement.get()
    }

    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.inner.fill_random(dst)
    }

    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let fault = self.fail_matching.get().and_then(|spec| {
            let (busy, needle) = spec
                .strip_prefix("busy:")
                .map_or((false, spec), |n| (true, n));
            query.sql.contains(needle).then_some(busy)
        });
        self.statements.borrow_mut().push(query.sql.clone());
        if let Some(busy) = fault {
            return Err(if busy {
                PortError::Busy("database is locked".to_owned())
            } else {
                PortError::Io("injected sql fault".to_owned())
            });
        }
        self.inner.exec_sql_direct(query)
    }

    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.inner.read_blob_direct(storage_key)
    }

    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.inner.write_blob_direct(storage_key, bytes)
    }

    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        self.inner.delete_blob_direct(storage_key)
    }
}

pub(crate) fn save_test_device_enrollment(
    storage: &mut impl StoragePort,
    trust_domain: &str,
    user_id: &str,
    status: DeviceEnrollmentStatus,
    device_id: &str,
    key_epoch_secrets: String,
    chain_version: i64,
) {
    let row = UserDeviceEnrollment {
        identity_trust_domain: trust_domain.to_owned(),
        user_id: user_id.to_owned(),
        status,
        device_id: device_id.to_owned(),
        signing_public_key: "pub-sign".to_owned(),
        signing_private_key: "SECRET-SIGN-KEY".to_owned(),
        encapsulation_public_key: "pub-enc".to_owned(),
        encapsulation_secret_key: "SECRET-ENC-KEY".to_owned(),
        key_epoch_secrets,
        chain_version,
        chain_state_hash: if chain_version == 0 {
            String::new()
        } else {
            "a".repeat(64)
        },
        updated_at: "2026-04-01T00:00:03Z".to_owned(),
    };
    let _ = save_user_device_enrollment(storage, &row, false).expect("save test enrollment");
}
