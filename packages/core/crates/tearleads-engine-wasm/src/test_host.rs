use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlValue, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::commands::{dispatch_engine_command, dispatch_engine_command_with_state};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::sql_codec_host::{
    HostBlobReply, HostBlobRequest, decode_blob_request, decode_sql_request, encode_blob_response,
    encode_sql_error_response, encode_sql_ok_response,
};

pub(crate) struct NativeCallbackHost {
    pub(crate) db: RefCell<NativeSqliteConnection>,
    pub(crate) blobs: RefCell<BTreeMap<String, Vec<u8>>>,
    now_ms: Cell<u64>,
    rng_counter: Cell<u64>,
    has_full_disk: Cell<bool>,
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
        })
    }

    pub(crate) fn advance_ms(&self, delta_ms: u64) {
        self.now_ms.set(self.now_ms.get().saturating_add(delta_ms));
    }

    /// Refuses every file from now on.
    pub(crate) fn fill_disk(&self) {
        self.has_full_disk.set(true);
    }

    /// Makes this host's random bytes differ from those of other hosts.
    pub(crate) fn start_rng_at(&self, counter: u64) {
        self.rng_counter.set(counter);
    }
}

impl EngineHostCallbacks for NativeCallbackHost {
    fn sql_exec(&self, request: &[u8]) -> Vec<u8> {
        let query = match decode_sql_request(request) {
            Ok(query) => query,
            Err(reason) => {
                return encode_sql_error_response(&PortError::InvalidInput(reason.to_owned()));
            }
        };
        match self.db.borrow_mut().exec(&query) {
            Ok(out) => {
                let columns: Vec<String> = out
                    .rows
                    .first()
                    .map(|r| r.columns.keys().cloned().collect())
                    .unwrap_or_default();
                let rows: Vec<Vec<SqlValue>> = out
                    .rows
                    .iter()
                    .map(|r| {
                        columns
                            .iter()
                            .map(|c| r.columns.get(c).cloned().unwrap_or(SqlValue::Null))
                            .collect()
                    })
                    .collect();
                encode_sql_ok_response(&columns, &rows, out.rows_affected).unwrap_or_else(
                    |reason| encode_sql_error_response(&PortError::Io(reason.to_owned())),
                )
            }
            Err(err) => encode_sql_error_response(&err),
        }
    }

    fn blob_op(&self, request: &[u8]) -> Vec<u8> {
        let reply = match decode_blob_request(request) {
            Ok(HostBlobRequest::Read(key)) => self
                .blobs
                .borrow()
                .get(&key)
                .map_or(HostBlobReply::NotFound, |b| HostBlobReply::Data(b.clone())),
            Ok(HostBlobRequest::Write(..)) if self.has_full_disk.get() => {
                HostBlobReply::Failed("no space left".to_owned())
            }
            Ok(HostBlobRequest::Write(key, bytes)) => {
                let _ = self.blobs.borrow_mut().insert(key, bytes);
                HostBlobReply::Done
            }
            Ok(HostBlobRequest::Delete(key)) => {
                let _ = self.blobs.borrow_mut().remove(&key);
                HostBlobReply::Done
            }
            Err(reason) => HostBlobReply::Failed(reason.to_owned()),
        };
        encode_blob_response(&reply)
    }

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
}

pub(crate) fn call_cmd_raw(host: &NativeCallbackHost, method: &str, params: &Value) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params }))
        .unwrap_or_else(|_| b"{}".to_vec());
    let resp_bytes = dispatch_engine_command(host, &req);
    serde_json::from_slice(&resp_bytes).unwrap_or(Value::Null)
}

pub(crate) fn call_state_raw(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params }))
        .unwrap_or_else(|_| b"{}".to_vec());
    let resp_bytes = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp_bytes).unwrap_or(Value::Null)
}

pub(crate) fn call_state_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_state_raw(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

/// The folders that the explorer finds for `query`, asked for as the app does.
pub(crate) fn explorer_folder_hits(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    query: &str,
) -> Value {
    let input = json!({ "slice": "explorer", "params": { "searchQuery": query } });
    let snapshot = call_state_ok(host, state, "getSliceSnapshot", &input);
    snapshot["result"]["state"]["searchContainerIds"].clone()
}

pub(crate) fn call_cmd(
    host: &NativeCallbackHost,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let resp = call_cmd_raw(host, method, params);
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
    fn sql_exec(&self, request: &[u8]) -> Vec<u8> {
        if let Ok(query) = decode_sql_request(request) {
            let fault = self.fail_matching.get().and_then(|spec| {
                let (busy, needle) = spec
                    .strip_prefix("busy:")
                    .map_or((false, spec), |n| (true, n));
                query.sql.contains(needle).then_some(busy)
            });
            self.statements.borrow_mut().push(query.sql);
            if let Some(busy) = fault {
                let err = if busy {
                    PortError::Busy("database is locked".to_owned())
                } else {
                    PortError::Io("injected sql fault".to_owned())
                };
                return encode_sql_error_response(&err);
            }
        }
        self.inner.sql_exec(request)
    }

    fn locks_per_statement(&self) -> bool {
        self.locks_per_statement.get()
    }

    fn blob_op(&self, request: &[u8]) -> Vec<u8> {
        self.inner.blob_op(request)
    }

    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.inner.fill_random(dst)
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
