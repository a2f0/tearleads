#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    GetVersionRequest, GetVersionResponse, InstallBlobKeyRequest, MigrateSchemaRequest,
    MigrateSchemaResponse, ReadBlobRequest, ReadBlobResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use super::take_bytes;
use crate::{
    tearleads_native_engine_close, tearleads_native_engine_open_memory,
    tearleads_native_engine_proto_call,
};

#[allow(unsafe_code)]
pub(super) fn call_native_proto_raw(handle: u64, method: &str, payload: Vec<u8>) -> RpcResponse {
    let req = RpcRequest {
        method: method.to_owned(),
        payload,
    }
    .encode_to_vec();
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_proto_call(
            handle,
            req.as_ptr(),
            req.len() as u64,
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    RpcResponse::decode(take_bytes(out_ptr, out_len).as_slice()).unwrap()
}

pub(super) fn call_native_proto_ok(handle: u64, method: &str, payload: Vec<u8>) -> Vec<u8> {
    let mut resp = call_native_proto_raw(handle, method, payload);
    let result = match resp.result.take() {
        Some(rpc_response::Result::Payload(bytes)) => Ok(bytes),
        other => Err(format!("unexpected RPC response for {method}: {other:?}")),
    };
    result.unwrap()
}

#[test]
#[allow(unsafe_code)]
fn native_engine_proto_call_dispatches_stateful_engine_rpcs() {
    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    assert_eq!(
        unsafe {
            tearleads_native_engine_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
        },
        0
    );

    let ver = GetVersionResponse::decode(
        call_native_proto_ok(
            handle,
            "tearleads.engine.v1.EngineSystemService/GetVersion",
            GetVersionRequest {}.encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert!(ver.table_count >= 70);

    let mig = MigrateSchemaResponse::decode(
        call_native_proto_ok(
            handle,
            "tearleads.engine.v1.EngineSystemService/MigrateSchema",
            MigrateSchemaRequest {}.encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(mig.schema_version, ver.schema_version);

    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "native-proto-ns".to_owned(),
            allow_local_seeding: false,
        }
        .encode_to_vec(),
    );
    let wrote = WriteBlobResponse::decode(
        call_native_proto_ok(
            handle,
            "tearleads.engine.v1.EngineBlobService/WriteBlob",
            WriteBlobRequest {
                storage_key: "proto/key".to_owned(),
                data: b"hello native proto".to_vec(),
                encryption: None,
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(wrote.byte_length, 18);

    let read = ReadBlobResponse::decode(
        call_native_proto_ok(
            handle,
            "tearleads.engine.v1.EngineBlobService/ReadBlob",
            ReadBlobRequest {
                storage_key: "proto/key".to_owned(),
                encryption: None,
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(read.data.as_deref(), Some(b"hello native proto".as_slice()));

    #[cfg(not(feature = "billing"))]
    {
        use tearleads_proto::v1::ErrorCode;
        let resp = call_native_proto_raw(
            handle,
            "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView",
            Vec::new(),
        );
        assert!(matches!(
            &resp.result,
            Some(rpc_response::Result::Error(err)) if err.code == i32::from(ErrorCode::Unimplemented)
        ));
    }

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
}

#[test]
#[allow(unsafe_code)]
fn native_sqlite_abi_classifies_sqlite_full_as_storage_full() {
    use serde_json::{Value, json};

    use crate::{
        tearleads_native_sqlite_close, tearleads_native_sqlite_exec,
        tearleads_native_sqlite_open_memory,
    };

    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    assert_eq!(
        unsafe {
            tearleads_native_sqlite_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
        },
        0
    );

    let run = |sql: &str| -> (i32, Value) {
        let req = serde_json::to_vec(&json!({ "sql": sql, "rowMode": "array" })).unwrap();
        let mut out_ptr = 0_u64;
        let mut out_len = 0_u64;
        let rc = unsafe {
            tearleads_native_sqlite_exec(
                handle,
                req.as_ptr(),
                req.len() as u64,
                &raw mut out_ptr,
                &raw mut out_len,
            )
        };
        let body: Value = serde_json::from_slice(&take_bytes(out_ptr, out_len)).unwrap();
        (rc, body)
    };

    assert_eq!(
        run("CREATE TABLE fill (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)").0,
        0
    );
    assert_eq!(run("PRAGMA max_page_count = 4").0, 0);
    let (rc, body) = run("INSERT INTO fill (id, payload) VALUES (1, zeroblob(65536))");
    assert_eq!(rc, 1);
    assert_eq!(body["kind"], "storage_full", "{body}");
    assert!(
        body["sqliteMessage"]
            .as_str()
            .unwrap_or("")
            .starts_with("SQLITE_FULL:"),
        "{body}"
    );

    assert_eq!(unsafe { tearleads_native_sqlite_close(handle) }, 0);
}
