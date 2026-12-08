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
use tearleads_proto::Message as _;
use tearleads_proto::v1::{PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response};
use tearleads_sqlite::NativeSqliteConnection;

use crate::{
    NATIVE_ABI_VERSION, tearleads_native_abi_version, tearleads_native_aead_open,
    tearleads_native_aead_seal, tearleads_native_backup_chunk_open,
    tearleads_native_backup_chunk_seal, tearleads_native_core_version,
    tearleads_native_dispatch_rpc, tearleads_native_free, tearleads_native_sqlite_close,
    tearleads_native_sqlite_exec, tearleads_native_sqlite_open_memory,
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

#[test]
fn c_abi_dispatch_rpc_and_core_version_round_trip() {
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe { tearleads_native_core_version(&raw mut out_ptr, &raw mut out_len) };
    assert_eq!(rc, 0);
    let version = String::from_utf8(read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(version, tearleads_core::CORE_VERSION);

    let envelope = RpcRequest {
        method: "tearleads.core.v1.CoreService/Ping".to_owned(),
        payload: PingRequest {
            message: "native-rpc".to_owned(),
        }
        .encode_to_vec(),
    };
    let req_bytes = envelope.encode_to_vec();
    let rc = unsafe {
        tearleads_native_dispatch_rpc(
            req_bytes.as_ptr(),
            u64::try_from(req_bytes.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let resp_bytes = read_and_free(out_ptr, out_len);
    let resp = RpcResponse::decode(resp_bytes.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref payload)) = resp.result else {
        panic!("expected payload response");
    };
    let ping = PingResponse::decode(payload.as_slice()).unwrap();
    assert_eq!(ping.message, "native-rpc");

    // Null input pointer with non-zero length returns structured invalid error.
    let rc = unsafe {
        tearleads_native_dispatch_rpc(ptr::null(), 4, &raw mut out_ptr, &raw mut out_len)
    };
    assert_eq!(rc, 1);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "invalid");
}

#[test]
fn c_abi_aead_and_backup_chunk_round_trip_and_tamper_detection() {
    let key = [0x42_u8; 32];
    let iv = [0x11_u8; 12];
    let aad = b"tearleads-blob-aad";
    let plaintext = b"native aes-256-gcm payload";

    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_aead_seal(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            aad.as_ptr(),
            u64::try_from(aad.len()).unwrap(),
            plaintext.as_ptr(),
            u64::try_from(plaintext.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let mut ciphertext = read_and_free(out_ptr, out_len);
    assert_eq!(ciphertext.len(), plaintext.len() + 16);

    let rc = unsafe {
        tearleads_native_aead_open(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            aad.as_ptr(),
            u64::try_from(aad.len()).unwrap(),
            ciphertext.as_ptr(),
            u64::try_from(ciphertext.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    assert_eq!(read_and_free(out_ptr, out_len), plaintext);

    // Tamper ciphertext body byte and confirm authentication fails with kind="crypto".
    ciphertext[0] ^= 0xff;
    let rc = unsafe {
        tearleads_native_aead_open(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            aad.as_ptr(),
            u64::try_from(aad.len()).unwrap(),
            ciphertext.as_ptr(),
            u64::try_from(ciphertext.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 1);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "crypto");

    // Restore body byte, tamper auth tag byte, and confirm authentication fails.
    ciphertext[0] ^= 0xff;
    let last_idx = ciphertext.len() - 1;
    ciphertext[last_idx] ^= 0xff;
    let rc = unsafe {
        tearleads_native_aead_open(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            aad.as_ptr(),
            u64::try_from(aad.len()).unwrap(),
            ciphertext.as_ptr(),
            u64::try_from(ciphertext.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 1);
    let err: Value = serde_json::from_slice(&read_and_free(out_ptr, out_len)).unwrap();
    assert_eq!(err["kind"], "crypto");
}

#[test]
fn c_abi_aead_empty_payload_round_trip() {
    let key = [0x42_u8; 32];
    let iv = [0x11_u8; 12];
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;

    // Empty plaintext & AAD with null pointers.
    let rc = unsafe {
        tearleads_native_aead_seal(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            ptr::null(),
            0,
            ptr::null(),
            0,
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let empty_ct = read_and_free(out_ptr, out_len);
    assert_eq!(empty_ct.len(), 16);
    let rc = unsafe {
        tearleads_native_aead_open(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            ptr::null(),
            0,
            empty_ct.as_ptr(),
            u64::try_from(empty_ct.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    assert_eq!(read_and_free(out_ptr, out_len), Vec::<u8>::new());
}

#[test]
fn c_abi_backup_chunk_round_trip() {
    let key = [0x42_u8; 32];
    let iv = [0x11_u8; 12];
    let plaintext = b"native aes-256-gcm payload";
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    // `.tbu` v19 backup chunk seal/open round-trip (56-byte file header + 12-byte chunk header).
    let file_header = [0x01_u8; 56];
    let chunk_header = [0x02_u8; 12];
    let rc = unsafe {
        tearleads_native_backup_chunk_seal(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            7,
            file_header.as_ptr(),
            56,
            chunk_header.as_ptr(),
            12,
            plaintext.as_ptr(),
            u64::try_from(plaintext.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let chunk_ct = read_and_free(out_ptr, out_len);
    let rc = unsafe {
        tearleads_native_backup_chunk_open(
            key.as_ptr(),
            32,
            iv.as_ptr(),
            12,
            7,
            file_header.as_ptr(),
            56,
            chunk_header.as_ptr(),
            12,
            chunk_ct.as_ptr(),
            u64::try_from(chunk_ct.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    assert_eq!(read_and_free(out_ptr, out_len), plaintext);
}

#[test]
fn native_abi_manifest_covers_every_exported_c_symbol() {
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::PathBuf;

    let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut exported = BTreeSet::new();
    for entry in fs::read_dir(&src_dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
            continue;
        }
        let source = fs::read_to_string(&path).unwrap();
        for line in source.lines() {
            let trimmed = line.trim();
            let Some(rest) = trimmed
                .strip_prefix("pub unsafe extern \"C\" fn ")
                .or_else(|| trimmed.strip_prefix("pub extern \"C\" fn "))
            else {
                continue;
            };
            if let Some(name) = rest.split('(').next() {
                exported.insert(name.trim().to_owned());
            }
        }
    }
    let manifested: BTreeSet<String> = crate::NATIVE_ABI_SYMBOL_NAMES
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    assert_eq!(
        exported, manifested,
        "Rust exported `extern \"C\" fn` symbols in tearleads-native must match packages/core/native-abi.json 1-for-1"
    );
}
