//! Fuzz harnesses for the Protobuf RPC dispatch boundaries across
//! `tearleads-core`, `tearleads-client`, `tearleads-viewmodels`, and
//! `tearleads-ffi`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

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

fn assert_valid_rpc_response(raw_response: &[u8]) -> RpcResponse {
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
    let resp = assert_valid_rpc_response(&tearleads_ffi::dispatch_owned_bytes(encoded));
    if let Some(rpc_response::Result::Error(ref err)) = resp.result {
        assert_ne!(
            err.code,
            i32::from(ErrorCode::Unimplemented),
            "registered Protobuf method {method} must be routed by tearleads-ffi"
        );
    }
}

#[test]
fn fuzz_every_registered_rpc_method_with_arbitrary_payload() {
    assert_ne!(ALL_RPC_METHODS.len(), 0);
    bolero::check!()
        .with_type::<(usize, Vec<u8>)>()
        .for_each(check_registered_rpc_method_payload);
}
