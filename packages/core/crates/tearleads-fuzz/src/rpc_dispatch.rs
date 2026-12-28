//! Fuzz harnesses for the Protobuf RPC dispatch boundaries across
//! `tearleads-core`, `tearleads-client`, `tearleads-viewmodels`,
//! `tearleads-ffi`, and `tearleads-engine-wasm`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult};
use tearleads_engine::blobs::BlobError;
use tearleads_engine_wasm::{
    ENGINE_METHOD_PREFIX, EngineHostCallbacks, WasmEngineState,
    dispatch_engine_proto_owned_with_state, dispatch_engine_proto_with_state,
};
use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

pub(crate) struct NoopFuzzEngineHost;

impl EngineHostCallbacks for NoopFuzzEngineHost {
    // Unreachable: this host overrides every `*_direct` method, so no
    // `host_sql_exec` or `host_blob_op` frame is ever built. An empty
    // response is a malformed frame, which decodes to an I/O error.
    fn sql_exec(&self, _request: &[u8]) -> Vec<u8> {
        Vec::new()
    }

    fn blob_op(&self, _request: &[u8]) -> Vec<u8> {
        Vec::new()
    }

    fn now_ms(&self) -> u64 {
        1_775_044_800_000
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        dst.fill(0x5a);
        Ok(())
    }

    fn exec_sql_direct(&self, _query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        Ok(SqlQueryResult {
            rows: Vec::new(),
            rows_affected: 0,
        })
    }

    fn read_blob_direct(&self, _storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        Ok(None)
    }

    fn write_blob_direct(&self, _storage_key: &str, _bytes: &[u8]) -> Result<(), BlobError> {
        Ok(())
    }

    fn delete_blob_direct(&self, _storage_key: &str) -> Result<(), BlobError> {
        Ok(())
    }
}

fn collect_proto_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_proto_files(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("proto") {
            out.push(path);
        }
    }
}

fn discover_all_rpc_methods() -> Vec<String> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let proto_root = manifest_dir.join("../../proto");
    let mut proto_files = Vec::new();
    collect_proto_files(&proto_root, &mut proto_files);
    proto_files.sort();

    let mut methods = Vec::new();
    for file in proto_files {
        let Ok(content) = fs::read_to_string(&file) else {
            continue;
        };
        let mut package = String::new();
        let mut service = String::new();
        for raw_line in content.lines() {
            let line = raw_line.trim();
            if let Some(rest) = line.strip_prefix("package ") {
                package = rest.trim_end_matches(';').trim().to_owned();
            } else if let Some(rest) = line.strip_prefix("service ") {
                service = rest
                    .split(['{', ' '])
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
            } else if let Some(rest) = line.strip_prefix("rpc ") {
                let rpc_name = rest
                    .split(['(', ' '])
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                if !package.is_empty() && !service.is_empty() && !rpc_name.is_empty() {
                    methods.push(format!("{package}.{service}/{rpc_name}"));
                }
            }
        }
    }
    methods.sort();
    methods.dedup();
    methods
}

static ALL_RPC_METHODS: LazyLock<Vec<String>> = LazyLock::new(discover_all_rpc_methods);

pub(crate) fn assert_valid_rpc_response(raw_response: &[u8]) -> RpcResponse {
    let decoded = RpcResponse::decode(raw_response)
        .expect("every dispatch boundary must return a decodable RpcResponse");
    assert!(
        decoded.result.is_some(),
        "RpcResponse must always populate either payload or error"
    );
    decoded
}

#[test]
fn discovers_registered_protobuf_rpc_methods() {
    assert!(
        ALL_RPC_METHODS.len() >= 100,
        "expected >= 100 Protobuf RPC methods under packages/core/proto, found {}",
        ALL_RPC_METHODS.len()
    );
}

pub(crate) fn check_raw_rpc_dispatch(bytes: &[u8]) {
    assert_valid_rpc_response(&tearleads_core::dispatch_bytes(bytes));
    assert_valid_rpc_response(&tearleads_client::dispatch_bytes(bytes));
    assert_valid_rpc_response(&tearleads_viewmodels::dispatch_bytes(bytes));
    assert_valid_rpc_response(&tearleads_ffi::dispatch_owned_bytes(bytes.to_owned()));
    let mut engine_state = WasmEngineState::new();
    assert_valid_rpc_response(&dispatch_engine_proto_with_state(
        &NoopFuzzEngineHost,
        &mut engine_state,
        bytes,
    ));
}

#[test]
fn fuzz_raw_rpc_dispatch_never_panics() {
    bolero::check!()
        .with_type::<Vec<u8>>()
        .for_each(|bytes| check_raw_rpc_dispatch(bytes));
}

pub(crate) fn check_registered_rpc_method_payload(input: &(usize, Vec<u8>)) {
    let (method_idx, payload) = input;
    let methods = &*ALL_RPC_METHODS;
    assert_ne!(methods.len(), 0);
    let method = &methods[*method_idx % methods.len()];
    // Avoid mutating the process-global ViewModelSession registry in
    // unrelated random fuzz iterations; ViewModelSession lifecycle and
    // capacity bounds are fuzzed directly on isolated instances.
    if method.ends_with("/CreateViewModelSession") {
        return;
    }
    let envelope = RpcRequest {
        method: method.clone(),
        payload: payload.clone(),
    };
    let encoded = envelope.encode_to_vec();
    let resp = if method.starts_with(ENGINE_METHOD_PREFIX) {
        let mut engine_state = WasmEngineState::new();
        assert_valid_rpc_response(&dispatch_engine_proto_owned_with_state(
            &NoopFuzzEngineHost,
            &mut engine_state,
            encoded,
        ))
    } else {
        assert_valid_rpc_response(&tearleads_ffi::dispatch_owned_bytes(encoded))
    };
    if let Some(rpc_response::Result::Error(ref err)) = resp.result {
        let is_disabled_billing =
            !cfg!(feature = "billing") && method.starts_with("tearleads.engine.billing.");
        if is_disabled_billing {
            assert_eq!(
                err.code,
                i32::from(ErrorCode::Unimplemented),
                "disabled commercial billing method {method} must fail closed as UNIMPLEMENTED"
            );
        } else {
            assert_ne!(
                err.code,
                i32::from(ErrorCode::Unimplemented),
                "registered Protobuf method {method} must be routed by its RPC dispatcher"
            );
        }
    }
}

/// The random run below may not reach every method.
#[test]
fn routes_every_registered_rpc_method() {
    for index in 0..ALL_RPC_METHODS.len() {
        check_registered_rpc_method_payload(&(index, Vec::new()));
    }
}

#[test]
fn fuzz_every_registered_rpc_method_with_arbitrary_payload() {
    assert_ne!(ALL_RPC_METHODS.len(), 0);
    bolero::check!()
        .with_type::<(usize, Vec<u8>)>()
        .for_each(check_registered_rpc_method_payload);
}
