#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    unsafe_code
)]

use std::ptr;

use serde_json::{Value, json};
use tearleads_proto::Message as _;
use tearleads_proto::v1::{PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response};

use crate::{
    NATIVE_ABI_VERSION, tearleads_native_abi_version, tearleads_native_aead_open,
    tearleads_native_aead_seal, tearleads_native_backup_chunk_open,
    tearleads_native_backup_chunk_seal, tearleads_native_core_version,
    tearleads_native_dispatch_rpc, tearleads_native_free, tearleads_native_sqlite_close,
    tearleads_native_sqlite_exec, tearleads_native_sqlite_open_memory,
};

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

/// Runs one call that writes an output buffer, checks its status and returns
/// what it wrote.
fn output(status: i32, call: impl FnOnce(*mut u64, *mut u64) -> i32) -> Vec<u8> {
    let (mut out_ptr, mut out_len) = (0_u64, 0_u64);
    assert_eq!(call(&raw mut out_ptr, &raw mut out_len), status);
    read_and_free(out_ptr, out_len)
}

/// The `kind` of the structured error that a refused call writes.
fn refusal(call: impl FnOnce(*mut u64, *mut u64) -> i32) -> Value {
    let error: Value = serde_json::from_slice(&output(1, call)).unwrap();
    error["kind"].clone()
}

fn len(bytes: &[u8]) -> u64 {
    u64::try_from(bytes.len()).unwrap()
}

fn sqlite_exec(handle: u64, request: &[u8]) -> impl FnOnce(*mut u64, *mut u64) -> i32 {
    move |out_ptr, out_len| unsafe {
        tearleads_native_sqlite_exec(handle, request.as_ptr(), len(request), out_ptr, out_len)
    }
}

const KEY: [u8; 32] = [0x42; 32];
const IV: [u8; 12] = [0x11; 12];
const PLAINTEXT: &[u8] = b"native aes-256-gcm payload";

fn aead_open(aad: &[u8], ciphertext: &[u8]) -> impl FnOnce(*mut u64, *mut u64) -> i32 {
    move |out_ptr, out_len| unsafe {
        tearleads_native_aead_open(
            KEY.as_ptr(),
            32,
            IV.as_ptr(),
            12,
            aad.as_ptr(),
            len(aad),
            ciphertext.as_ptr(),
            len(ciphertext),
            out_ptr,
            out_len,
        )
    }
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

    let create = serde_json::to_vec(&json!({
        "sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)"
    }))
    .unwrap();
    let created: Value = serde_json::from_slice(&output(0, sqlite_exec(handle, &create))).unwrap();
    assert_eq!(created, json!([]));

    let insert = serde_json::to_vec(&json!({
        "sql": "INSERT INTO items (name) VALUES (?)",
        "bind": ["native-rust"],
        "rowMode": "array"
    }))
    .unwrap();
    output(0, sqlite_exec(handle, &insert));

    let select = serde_json::to_vec(&json!({
        "sql": "SELECT id, name FROM items",
        "rowMode": "object"
    }))
    .unwrap();
    let rows: Value = serde_json::from_slice(&output(0, sqlite_exec(handle, &select))).unwrap();
    assert_eq!(rows, json!([{ "id": 1, "name": "native-rust" }]));

    assert_eq!(unsafe { tearleads_native_sqlite_close(handle) }, 0);
    assert_eq!(unsafe { tearleads_native_sqlite_close(handle) }, 0);
    assert_eq!(refusal(sqlite_exec(handle, &select)), "invalid");
}

#[test]
fn c_abi_dispatch_rpc_and_core_version_round_trip() {
    let version = output(0, |out_ptr, out_len| unsafe {
        tearleads_native_core_version(out_ptr, out_len)
    });
    assert_eq!(version, tearleads_core::CORE_VERSION.as_bytes());

    let request = RpcRequest {
        method: "tearleads.core.v1.CoreService/Ping".to_owned(),
        payload: PingRequest {
            message: "native-rpc".to_owned(),
        }
        .encode_to_vec(),
    }
    .encode_to_vec();
    let answer = output(0, |out_ptr, out_len| unsafe {
        tearleads_native_dispatch_rpc(request.as_ptr(), len(&request), out_ptr, out_len)
    });
    let answer = RpcResponse::decode(answer.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref payload)) = answer.result else {
        panic!("expected payload response");
    };
    let ping = PingResponse::decode(payload.as_slice()).unwrap();
    assert_eq!(ping.message, "native-rpc");

    // A null input pointer with a length above zero is refused.
    let kind = refusal(|out_ptr, out_len| unsafe {
        tearleads_native_dispatch_rpc(ptr::null(), 4, out_ptr, out_len)
    });
    assert_eq!(kind, "invalid");
}

#[test]
fn c_abi_aead_round_trip_and_tamper_detection() {
    let aad = b"tearleads-blob-aad";
    let mut ciphertext = output(0, |out_ptr, out_len| unsafe {
        tearleads_native_aead_seal(
            KEY.as_ptr(),
            32,
            IV.as_ptr(),
            12,
            aad.as_ptr(),
            len(aad),
            PLAINTEXT.as_ptr(),
            len(PLAINTEXT),
            out_ptr,
            out_len,
        )
    });
    assert_eq!(ciphertext.len(), PLAINTEXT.len() + 16);
    assert_eq!(output(0, aead_open(aad, &ciphertext)), PLAINTEXT);

    // One changed byte of the body, then one of the tag, fails authentication.
    for changed in [0, ciphertext.len() - 1] {
        ciphertext[changed] ^= 0xff;
        assert_eq!(refusal(aead_open(aad, &ciphertext)), "crypto");
        ciphertext[changed] ^= 0xff;
    }
}

#[test]
fn c_abi_aead_empty_payload_round_trip() {
    // No plaintext and no associated data, both as null pointers.
    let sealed = output(0, |out_ptr, out_len| unsafe {
        tearleads_native_aead_seal(
            KEY.as_ptr(),
            32,
            IV.as_ptr(),
            12,
            ptr::null(),
            0,
            ptr::null(),
            0,
            out_ptr,
            out_len,
        )
    });
    assert_eq!(sealed.len(), 16);
    let opened = output(0, |out_ptr, out_len| unsafe {
        tearleads_native_aead_open(
            KEY.as_ptr(),
            32,
            IV.as_ptr(),
            12,
            ptr::null(),
            0,
            sealed.as_ptr(),
            len(&sealed),
            out_ptr,
            out_len,
        )
    });
    assert_eq!(opened, Vec::<u8>::new());
}

#[test]
fn c_abi_backup_chunk_round_trip() {
    // `.tbu` v19 backup chunk seal/open round-trip (56-byte file header + 12-byte chunk header).
    let file_header = [0x01_u8; 56];
    let chunk_header = [0x02_u8; 12];
    macro_rules! chunk {
        ($call:ident, $input:expr) => {
            output(0, |out_ptr, out_len| unsafe {
                $call(
                    KEY.as_ptr(),
                    32,
                    IV.as_ptr(),
                    12,
                    7,
                    file_header.as_ptr(),
                    56,
                    chunk_header.as_ptr(),
                    12,
                    $input.as_ptr(),
                    len($input),
                    out_ptr,
                    out_len,
                )
            })
        };
    }
    let sealed = chunk!(tearleads_native_backup_chunk_seal, PLAINTEXT);
    let opened = chunk!(tearleads_native_backup_chunk_open, &sealed);
    assert_eq!(opened, PLAINTEXT);
}
