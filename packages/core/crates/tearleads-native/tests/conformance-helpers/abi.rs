//! Pure black-box C ABI v6 transport wrapper for conformance tests.
//!
//! Imports ONLY `tearleads_native::tearleads_native_*` symbols and
//! `tearleads_proto` messages — zero internal Tearleads engine, client, core,
//! or host crates — mirroring what a foreign-language SDK binding sees.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    dead_code
)]

use std::fs;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use tearleads_native::{
    tearleads_native_abi_version, tearleads_native_core_version, tearleads_native_dispatch_rpc,
    tearleads_native_engine_close, tearleads_native_engine_open_memory,
    tearleads_native_engine_open_persistent, tearleads_native_engine_proto_call,
    tearleads_native_free,
};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{ErrorResponse, RpcRequest, RpcResponse, rpc_response};

pub(crate) const EXPECTED_ABI_VERSION: u32 = 6;
pub(crate) const STATUS_OK: i32 = 0;
pub(crate) const STATUS_ERROR: i32 = 1;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Ephemeral temp directory cleaned up on drop.
pub(crate) struct TempDir(PathBuf);

impl TempDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "tearleads-abi-conf-{prefix}-{}-{}-{}",
            std::process::id(),
            UNIX_EPOCH.elapsed().unwrap_or_default().as_nanos(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir_all(&dir).expect("create conformance temp dir");
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Copies a native output buffer out of library memory and releases it via
/// `tearleads_native_free`.
#[allow(unsafe_code)]
pub(crate) fn take_native_bytes(ptr_addr: u64, len: u64) -> Vec<u8> {
    if ptr_addr == 0 || len == 0 {
        return Vec::new();
    }
    let addr = usize::try_from(ptr_addr).expect("valid output pointer address");
    let byte_len = usize::try_from(len).expect("valid output byte length");
    let raw = ptr::with_exposed_provenance::<u8>(addr);
    // SAFETY: `(ptr_addr, len)` is an owned output slice returned by a
    // `tearleads_native_*` symbol and freed exactly once immediately after copy.
    let copy = unsafe { std::slice::from_raw_parts(raw, byte_len) }.to_vec();
    // SAFETY: Matches the single-free ownership contract for `(ptr_addr, len)`.
    unsafe { tearleads_native_free(ptr_addr, len) };
    copy
}

pub(crate) fn abi_version() -> u32 {
    tearleads_native_abi_version()
}

#[allow(unsafe_code)]
pub(crate) fn core_version() -> String {
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    // SAFETY: Passing valid writable out pointers to `tearleads_native_core_version`.
    let rc = unsafe { tearleads_native_core_version(&raw mut out_ptr, &raw mut out_len) };
    assert_eq!(rc, STATUS_OK, "tearleads_native_core_version failed");
    String::from_utf8(take_native_bytes(out_ptr, out_len)).expect("UTF-8 core version")
}

#[allow(unsafe_code)]
pub(crate) fn dispatch_stateless_raw(request_bytes: &[u8]) -> (i32, Vec<u8>) {
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let req_ptr = if request_bytes.is_empty() {
        ptr::null()
    } else {
        request_bytes.as_ptr()
    };
    let req_len = u64::try_from(request_bytes.len()).expect("request length fits u64");
    // SAFETY: `req_ptr/req_len` covers readable slice memory; out pointers are writable.
    let rc = unsafe {
        tearleads_native_dispatch_rpc(req_ptr, req_len, &raw mut out_ptr, &raw mut out_len)
    };
    (rc, take_native_bytes(out_ptr, out_len))
}

pub(crate) fn dispatch_stateless_rpc(method: &str, payload: Vec<u8>) -> RpcResponse {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload,
    }
    .encode_to_vec();
    let (rc, resp_bytes) = dispatch_stateless_raw(&envelope);
    assert_eq!(rc, STATUS_OK, "stateless RPC {method} returned FFI error");
    RpcResponse::decode(resp_bytes.as_slice()).expect("decode RpcResponse")
}

pub(crate) fn call_stateless<
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
>(
    method: &str,
    req: &Req,
) -> Resp {
    let mut resp = dispatch_stateless_rpc(method, req.encode_to_vec());
    match resp.result.take() {
        Some(rpc_response::Result::Payload(bytes)) => {
            Resp::decode(bytes.as_slice()).expect("decode stateless response payload")
        }
        other => panic!("expected payload for {method}, got {other:?}"),
    }
}

/// RAII wrapper over an opaque `u64` native engine handle.
pub(crate) struct NativeEngineHandle {
    handle: u64,
    closed: bool,
}

impl NativeEngineHandle {
    #[allow(unsafe_code)]
    pub(crate) fn open_memory() -> Self {
        let mut handle = 0_u64;
        let mut err_ptr = 0_u64;
        let mut err_len = 0_u64;
        // SAFETY: Passing valid writable out pointers to `open_memory`.
        let rc = unsafe {
            tearleads_native_engine_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
        };
        if rc != STATUS_OK {
            let err = String::from_utf8_lossy(&take_native_bytes(err_ptr, err_len)).into_owned();
            panic!("tearleads_native_engine_open_memory failed (rc={rc}): {err}");
        }
        assert_ne!(handle, 0);
        Self {
            handle,
            closed: false,
        }
    }

    #[allow(unsafe_code)]
    pub(crate) fn open_persistent(
        db_path: &Path,
        store_key: &[u8; 32],
        blob_dir: &Path,
        guard_fn: Option<extern "C" fn() -> i32>,
    ) -> Self {
        fs::create_dir_all(blob_dir).expect("create blob directory");
        let db_str = db_path.to_str().expect("UTF-8 db path");
        let blob_str = blob_dir.to_str().expect("UTF-8 blob dir");
        let guard_addr = guard_fn.map_or(0_u64, |f| f as usize as u64);
        let mut handle = 0_u64;
        let mut err_ptr = 0_u64;
        let mut err_len = 0_u64;
        // SAFETY: Input slices are valid for the call duration; guard trampoline (if any)
        // is a static `extern "C"` fn valid beyond close; out pointers are writable.
        let rc = unsafe {
            tearleads_native_engine_open_persistent(
                db_str.as_ptr(),
                u64::try_from(db_str.len()).expect("db_str len"),
                store_key.as_ptr(),
                32,
                blob_str.as_ptr(),
                u64::try_from(blob_str.len()).expect("blob_str len"),
                guard_addr,
                &raw mut handle,
                &raw mut err_ptr,
                &raw mut err_len,
            )
        };
        if rc != STATUS_OK {
            let err = String::from_utf8_lossy(&take_native_bytes(err_ptr, err_len)).into_owned();
            panic!("tearleads_native_engine_open_persistent failed (rc={rc}): {err}");
        }
        assert_ne!(handle, 0);
        Self {
            handle,
            closed: false,
        }
    }

    pub(crate) const fn raw_handle(&self) -> u64 {
        self.handle
    }

    #[allow(unsafe_code)]
    pub(crate) fn call_raw_envelope(&self, envelope_bytes: &[u8]) -> (i32, Vec<u8>) {
        let mut out_ptr = 0_u64;
        let mut out_len = 0_u64;
        let req_ptr = if envelope_bytes.is_empty() {
            ptr::null()
        } else {
            envelope_bytes.as_ptr()
        };
        let req_len = u64::try_from(envelope_bytes.len()).expect("envelope len");
        // SAFETY: `req_ptr/req_len` covers readable slice memory; out pointers are writable.
        let rc = unsafe {
            tearleads_native_engine_proto_call(
                self.handle,
                req_ptr,
                req_len,
                &raw mut out_ptr,
                &raw mut out_len,
            )
        };
        (rc, take_native_bytes(out_ptr, out_len))
    }

    pub(crate) fn call_rpc(&self, method: &str, payload: Vec<u8>) -> RpcResponse {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload,
        }
        .encode_to_vec();
        let (rc, resp_bytes) = self.call_raw_envelope(&envelope);
        assert_eq!(rc, STATUS_OK, "engine proto call {method} failed FFI layer");
        RpcResponse::decode(resp_bytes.as_slice()).expect("decode engine RpcResponse")
    }

    pub(crate) fn call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        &self,
        method: &str,
        req: &Req,
    ) -> Resp {
        let mut resp = self.call_rpc(method, req.encode_to_vec());
        match resp.result.take() {
            Some(rpc_response::Result::Payload(bytes)) => {
                Resp::decode(bytes.as_slice()).expect("decode engine response payload")
            }
            other => panic!("expected payload for {method}, got {other:?}"),
        }
    }

    pub(crate) fn call_err<Req: tearleads_proto::Message>(
        &self,
        method: &str,
        req: &Req,
    ) -> ErrorResponse {
        let mut resp = self.call_rpc(method, req.encode_to_vec());
        match resp.result.take() {
            Some(rpc_response::Result::Error(err)) => err,
            other => panic!("expected error for {method}, got {other:?}"),
        }
    }

    pub(crate) fn bootstrap_engine(&self, blob_key: [u8; 32], ns: &str) {
        let _: pb::MigrateSchemaResponse = self.call(
            "tearleads.engine.v1.EngineSystemService/MigrateSchema",
            &pb::MigrateSchemaRequest {},
        );
        let _: pb::InstallBlobKeyResponse = self.call(
            "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
            &pb::InstallBlobKeyRequest {
                blob_key: blob_key.to_vec(),
                blob_namespace: ns.to_owned(),
                allow_local_seeding: false,
            },
        );
    }

    #[allow(unsafe_code)]
    pub(crate) fn close(mut self) -> i32 {
        self.closed = true;
        // SAFETY: `self.handle` is a handle returned by `open_memory` or `open_persistent`.
        unsafe { tearleads_native_engine_close(self.handle) }
    }
}

pub(crate) fn save_doc_req(
    local_id: &str,
    document_id: Option<&str>,
    container_id: &str,
    org_id: Option<&str>,
    seed: &str,
    text: &str,
) -> pb::SaveDocumentRequest {
    let mut req = pb::SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.document_id = document_id.map(str::to_owned);
    req.container_id = Some(container_id.to_owned());
    req.organization_id = org_id.map(str::to_owned);
    req.effective_access_level = Some("write".to_owned());
    seed.clone_into(&mut req.runtime_peer_seed);
    req.text = Some(text.to_owned());
    req
}

impl Drop for NativeEngineHandle {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if !self.closed {
            self.closed = true;
            // SAFETY: Releases open handle once on drop.
            let _ = unsafe { tearleads_native_engine_close(self.handle) };
        }
    }
}
