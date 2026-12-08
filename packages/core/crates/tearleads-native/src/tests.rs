#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    unsafe_code
)]

use std::ptr;

use serde_json::{Value, json};
use tearleads_client::capabilities::HostCapabilities;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{
    ClockPort, HostCapabilityPort, HttpPort, HttpRequest, HttpResponse, PortError, RngPort,
    SaveFileRequest, SqlQuery, SqlValue, SubscriptionManagementOutcome, WebSocketFrame,
    WebSocketPort, WebSocketState,
};
use tearleads_ffi::native_host::{NativeEffectOutcome, NativeHostRuntime, cli_host_capabilities};
use tearleads_sqlite::NativeSqliteConnection;

use crate::{
    NATIVE_ABI_VERSION, tearleads_native_abi_version, tearleads_native_free,
    tearleads_native_sqlite_close, tearleads_native_sqlite_exec,
    tearleads_native_sqlite_open_memory,
};

struct NoopHttp;
impl HttpPort for NoopHttp {
    fn send(&mut self, _request: &HttpRequest) -> Result<HttpResponse, PortError> {
        Err(PortError::Unavailable("unused".to_owned()))
    }
}

struct NoopWs;
impl WebSocketPort for NoopWs {
    fn state(&self) -> WebSocketState {
        WebSocketState::Closed
    }
    fn connect(&mut self, _url: &str) -> Result<(), PortError> {
        Err(PortError::Unavailable("unused".to_owned()))
    }
    fn send(&mut self, _frame: WebSocketFrame) -> Result<(), PortError> {
        Err(PortError::Unavailable("unused".to_owned()))
    }
    fn close(&mut self, _code: Option<u16>, _reason: Option<&str>) {}
}

struct FixedClock;
impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        1_700_000_000_000
    }
}

struct ZeroRng;
impl RngPort for ZeroRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        dest.fill(0);
        Ok(())
    }
}

struct CliCaps;
impl HostCapabilityPort for CliCaps {
    fn capabilities(&self) -> HostCapabilities {
        cli_host_capabilities()
    }
    fn save_file(&mut self, _request: &SaveFileRequest) -> Result<(), PortError> {
        Ok(())
    }
    fn open_subscription_management(
        &mut self,
        _management_url: &str,
    ) -> Result<SubscriptionManagementOutcome, PortError> {
        Err(PortError::Unavailable("unused".to_owned()))
    }
    fn clear_native_cache(&mut self) -> Result<(), PortError> {
        Err(PortError::Unavailable("unused".to_owned()))
    }
}

fn read_and_free(ptr_addr: u64, len: u64) -> Vec<u8> {
    if ptr_addr == 0 || len == 0 {
        return Vec::new();
    }
    let addr = usize::try_from(ptr_addr).unwrap();
    let byte_len = usize::try_from(len).unwrap();
    let raw = ptr::with_exposed_provenance::<u8>(addr);
    let copy = unsafe { std::slice::from_raw_parts(raw, byte_len) }.to_vec();
    unsafe { tearleads_native_free(ptr_addr, len) };
    copy
}

#[test]
fn c_abi_sqlite_memory_round_trip_and_double_close() {
    assert_eq!(tearleads_native_abi_version(), NATIVE_ABI_VERSION);

    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    let rc = unsafe {
        tearleads_native_sqlite_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
    };
    assert_eq!(rc, 0);
    assert!(handle > 0);
    assert_eq!(err_ptr, 0);

    let create_req = serde_json::to_vec(&json!({
        "sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)"
    }))
    .unwrap();
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_sqlite_exec(
            handle,
            create_req.as_ptr(),
            u64::try_from(create_req.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let create_out: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(create_out, json!([]));

    let insert_req = serde_json::to_vec(&json!({
        "sql": "INSERT INTO items (name) VALUES (?)",
        "bind": ["native-rust"],
        "rowMode": "array"
    }))
    .unwrap();
    let rc = unsafe {
        tearleads_native_sqlite_exec(
            handle,
            insert_req.as_ptr(),
            u64::try_from(insert_req.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let _ = read_and_free(out_ptr, out_len);

    let select_req = serde_json::to_vec(&json!({
        "sql": "SELECT id, name FROM items",
        "rowMode": "object"
    }))
    .unwrap();
    let rc = unsafe {
        tearleads_native_sqlite_exec(
            handle,
            select_req.as_ptr(),
            u64::try_from(select_req.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let rows: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(rows, json!([{ "id": 1, "name": "native-rust" }]));

    assert_eq!(unsafe { tearleads_native_sqlite_close(handle) }, 0);
    assert_eq!(unsafe { tearleads_native_sqlite_close(handle) }, 0);

    let rc = unsafe {
        tearleads_native_sqlite_exec(
            handle,
            select_req.as_ptr(),
            u64::try_from(select_req.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 1);
    let err_json: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err_json["kind"], "invalid");
}

#[test]
fn native_host_runtime_executes_sql_effects_via_native_sqlite() {
    let storage = NativeSqliteConnection::open_memory().unwrap();
    let mut runtime =
        NativeHostRuntime::new(storage, NoopHttp, NoopWs, FixedClock, ZeroRng, CliCaps).unwrap();
    assert!(runtime.capability_evaluation().valid);

    let batch = runtime.execute_effects(
        None,
        None,
        &[
            HostEffect::ExecuteSql {
                request_id: 1,
                query: SqlQuery {
                    sql: "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)".to_owned(),
                    bindings: Vec::new(),
                },
            },
            HostEffect::ExecuteSql {
                request_id: 2,
                query: SqlQuery {
                    sql: "INSERT INTO kv (k, v) VALUES (?, ?)".to_owned(),
                    bindings: vec![
                        SqlValue::Text("mode".to_owned()),
                        SqlValue::Text("native".to_owned()),
                    ],
                },
            },
            HostEffect::ExecuteSql {
                request_id: 3,
                query: SqlQuery {
                    sql: "SELECT v FROM kv WHERE k = ?".to_owned(),
                    bindings: vec![SqlValue::Text("mode".to_owned())],
                },
            },
        ],
    );
    assert!(batch.is_ok());
    assert_eq!(batch.completed.len(), 3);
    let Some(NativeEffectOutcome::Sql { request_id, result }) = batch.completed.last() else {
        panic!("expected SQL outcome");
    };
    assert_eq!(*request_id, 3);
    assert_eq!(result.rows.len(), 1);
    assert_eq!(
        result.rows[0].columns.get("v"),
        Some(&SqlValue::Text("native".to_owned()))
    );
}
