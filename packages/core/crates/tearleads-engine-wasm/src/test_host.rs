use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_sqlite::NativeSqliteConnection;

use crate::commands::{dispatch_engine_command, dispatch_engine_command_with_state};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::sql_codec::{decode_sql_value, encode_sql_value};

pub(crate) struct NativeCallbackHost {
    pub(crate) db: RefCell<NativeSqliteConnection>,
    pub(crate) blobs: RefCell<BTreeMap<String, Vec<u8>>>,
    now_ms: Cell<u64>,
    rng_counter: Cell<u64>,
}

impl NativeCallbackHost {
    pub(crate) fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        let conn = NativeSqliteConnection::open_memory()?;
        Ok(Self {
            db: RefCell::new(conn),
            blobs: RefCell::new(BTreeMap::new()),
            now_ms: Cell::new(1_775_044_800_000),
            rng_counter: Cell::new(1),
        })
    }

    pub(crate) fn advance_ms(&self, delta_ms: u64) {
        self.now_ms.set(self.now_ms.get().saturating_add(delta_ms));
    }
}

impl EngineHostCallbacks for NativeCallbackHost {
    fn sql_exec(&self, request_json: &[u8]) -> Vec<u8> {
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(request_json) else {
            return json!({"ok": false, "kind": "invalid_input", "message": "bad json"})
                .to_string()
                .into_bytes();
        };
        let sql = obj
            .get("sql")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let raw_binds = obj
            .get("bindings")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let mut bindings = Vec::with_capacity(raw_binds.len());
        for b in raw_binds {
            match decode_sql_value(b) {
                Ok(v) => bindings.push(v),
                Err(e) => {
                    return json!({"ok": false, "kind": "invalid_input", "message": e.to_string()})
                        .to_string()
                        .into_bytes();
                }
            }
        }
        let res = self.db.borrow_mut().exec(&SqlQuery { sql, bindings });
        match res {
            Ok(out) => {
                let columns: Vec<String> = out
                    .rows
                    .first()
                    .map(|r| r.columns.keys().cloned().collect())
                    .unwrap_or_default();
                let mut rows = Vec::with_capacity(out.rows.len());
                for r in &out.rows {
                    let vals: Vec<Value> = columns
                        .iter()
                        .map(|c| {
                            r.columns
                                .get(c)
                                .and_then(|v| encode_sql_value(v).ok())
                                .unwrap_or(Value::Null)
                        })
                        .collect();
                    rows.push(Value::Array(vals));
                }
                json!({
                    "ok": true,
                    "columns": columns,
                    "rows": rows,
                    "rowsAffected": out.rows_affected,
                })
                .to_string()
                .into_bytes()
            }
            Err(err) => {
                let kind = match err {
                    PortError::Busy(_) => "busy",
                    PortError::Unavailable(_) => "unavailable",
                    PortError::InvalidInput(_) => "invalid_input",
                    PortError::CryptoFailed(_) => "crypto_failed",
                    PortError::Io(_) | PortError::Network(_) => "io",
                };
                json!({"ok": false, "kind": kind, "message": err.to_string()})
                    .to_string()
                    .into_bytes()
            }
        }
    }

    fn blob_op(&self, request_json: &[u8]) -> Vec<u8> {
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(request_json) else {
            return json!({"ok": false, "message": "bad blob json"})
                .to_string()
                .into_bytes();
        };
        let op = obj.get("op").and_then(Value::as_str).unwrap_or("");
        let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
        match op {
            "read" => {
                let data = self
                    .blobs
                    .borrow()
                    .get(key)
                    .map_or(Value::Null, |b| Value::String(encode_canonical_base64(b)));
                json!({"ok": true, "data": data}).to_string().into_bytes()
            }
            "write" => {
                let b64 = obj.get("data").and_then(Value::as_str).unwrap_or("");
                match decode_canonical_base64(b64) {
                    Some(bytes) => {
                        self.blobs.borrow_mut().insert(key.to_owned(), bytes);
                        json!({"ok": true}).to_string().into_bytes()
                    }
                    None => json!({"ok": false, "message": "bad base64"})
                        .to_string()
                        .into_bytes(),
                }
            }
            "delete" => {
                let _ = self.blobs.borrow_mut().remove(key);
                json!({"ok": true}).to_string().into_bytes()
            }
            _ => json!({"ok": false, "message": "unknown blob op"})
                .to_string()
                .into_bytes(),
        }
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

pub(crate) struct FaultySqlHost {
    pub(crate) inner: NativeCallbackHost,
    pub(crate) fail_matching: Cell<Option<&'static str>>,
}

impl EngineHostCallbacks for FaultySqlHost {
    fn sql_exec(&self, request_json: &[u8]) -> Vec<u8> {
        if let Some(needle) = self.fail_matching.get()
            && std::str::from_utf8(request_json).is_ok_and(|s| s.contains(needle))
        {
            return json!({"ok": false, "kind": "storage", "message": "injected sql fault"})
                .to_string()
                .into_bytes();
        }
        self.inner.sql_exec(request_json)
    }

    fn blob_op(&self, request_json: &[u8]) -> Vec<u8> {
        self.inner.blob_op(request_json)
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
