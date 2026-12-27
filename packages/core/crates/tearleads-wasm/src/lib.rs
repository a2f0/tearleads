//! Thin WebAssembly boundary over `tearleads-core`, `tearleads-client`, and
//! `tearleads-viewmodels`.
//!
//! Delegates all Protobuf RPC routing and request zeroization to
//! `tearleads-ffi` so WebAssembly and native hosts share one dispatcher with
//! zero drift. On `wasm32`, exposes a minimal 6-symbol `extern "C"` ABI
//! (`alloc`, `free`, `dispatch`, `result_len`, `core_version_ptr`,
//! `core_version_len`) consumed directly by `syncGlue.js` without
//! `wasm-bindgen` glue generation or post-processing.

/// Executes an encoded `tearleads.core.v1.RpcRequest` and returns an encoded
/// `tearleads.core.v1.RpcResponse`, wiping `request_bytes` before returning.
#[must_use]
pub fn dispatch(request_bytes: Vec<u8>) -> Vec<u8> {
    #[cfg(feature = "page-only")]
    {
        tearleads_ffi::dispatch_page_owned_bytes(request_bytes)
    }
    #[cfg(not(feature = "page-only"))]
    {
        tearleads_ffi::dispatch_owned_bytes(request_bytes)
    }
}

/// Returns the semantic version of the compiled core module.
#[must_use]
pub const fn core_version() -> &'static str {
    tearleads_core::CORE_VERSION
}

#[cfg(any(target_arch = "wasm32", test))]
mod wasm_abi {
    use core::ptr;
    use core::sync::atomic::{AtomicUsize, Ordering};

    use zeroize::Zeroize as _;

    static LAST_RESULT_LEN: AtomicUsize = AtomicUsize::new(0);

    pub(super) fn into_exact_boxed_slice(mut bytes: Vec<u8>) -> Box<[u8]> {
        if bytes.capacity() == bytes.len() {
            bytes.into_boxed_slice()
        } else {
            // Copy into an exact-size allocation first, then zeroize the
            // oversized `Vec` so secret bytes never linger in freed linear
            // memory when `into_boxed_slice` would shrink-reallocate.
            let exact = Box::<[u8]>::from(bytes.as_slice());
            bytes.zeroize();
            exact
        }
    }

    /// Allocates a zero-initialized, exact-sized `len`-byte buffer in linear
    /// memory. Returns null when `len == 0`.
    ///
    /// Ownership of non-null buffers must be transferred to
    /// [`tearleads_wasm_dispatch`] or released via [`tearleads_wasm_free`].
    #[cfg_attr(target_arch = "wasm32", allow(unsafe_code))]
    #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
    #[must_use]
    pub extern "C" fn tearleads_wasm_alloc(len: usize) -> *mut u8 {
        if len == 0 {
            return ptr::null_mut();
        }
        let boxed = vec![0_u8; len].into_boxed_slice();
        Box::into_raw(boxed).cast::<u8>()
    }

    /// Zeroizes and frees an exact-sized buffer previously returned by
    /// [`tearleads_wasm_alloc`] or [`tearleads_wasm_dispatch`].
    ///
    /// # Safety
    /// `(ptr, len)` must either be `(null, _)` / `(_, 0)` or an exact buffer
    /// allocated by this module that has not yet been freed or consumed.
    #[allow(unsafe_code)]
    #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
    pub unsafe extern "C" fn tearleads_wasm_free(ptr: *mut u8, len: usize) {
        if ptr.is_null() || len == 0 {
            return;
        }
        let slice_ptr = ptr::slice_from_raw_parts_mut(ptr, len);
        // SAFETY: `(ptr, len)` originated from `Box::into_raw` on an exact `Box<[u8]>`.
        let mut boxed = unsafe { Box::from_raw(slice_ptr) };
        boxed.zeroize();
    }

    /// Takes ownership of `(req_ptr, req_len)`, runs Protobuf RPC dispatch
    /// (wiping the request buffer), stores the response byte length for
    /// [`tearleads_wasm_result_len`], and returns the owned response pointer
    /// (which the caller must copy and release via [`tearleads_wasm_free`]).
    ///
    /// # Safety
    /// When `req_ptr` is non-null and `req_len > 0`, `(req_ptr, req_len)` must
    /// be an exact buffer previously returned by [`tearleads_wasm_alloc`] and
    /// not yet freed or consumed.
    #[allow(unsafe_code)]
    #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
    pub unsafe extern "C" fn tearleads_wasm_dispatch(req_ptr: *mut u8, req_len: usize) -> *mut u8 {
        let request_bytes = if req_ptr.is_null() || req_len == 0 {
            Vec::new()
        } else {
            let slice_ptr = ptr::slice_from_raw_parts_mut(req_ptr, req_len);
            // SAFETY: Caller transfers ownership of an exact `Box<[u8]>` from `tearleads_wasm_alloc`.
            let boxed = unsafe { Box::from_raw(slice_ptr) };
            boxed.into_vec()
        };

        let response = crate::dispatch(request_bytes);
        if response.is_empty() {
            LAST_RESULT_LEN.store(0, Ordering::Relaxed);
            return ptr::null_mut();
        }
        let boxed = into_exact_boxed_slice(response);
        let len = boxed.len();
        LAST_RESULT_LEN.store(len, Ordering::Relaxed);
        Box::into_raw(boxed).cast::<u8>()
    }

    /// Returns the byte length of the buffer returned by the most recent
    /// [`tearleads_wasm_dispatch`] call.
    #[cfg_attr(target_arch = "wasm32", allow(unsafe_code))]
    #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
    #[must_use]
    pub extern "C" fn tearleads_wasm_result_len() -> usize {
        LAST_RESULT_LEN.load(Ordering::Relaxed)
    }

    /// Returns a pointer to the static UTF-8 semantic version string.
    #[cfg_attr(target_arch = "wasm32", allow(unsafe_code))]
    #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
    #[must_use]
    pub const extern "C" fn tearleads_wasm_core_version_ptr() -> *const u8 {
        crate::core_version().as_ptr()
    }

    /// Returns the byte length of the static UTF-8 semantic version string.
    #[cfg_attr(target_arch = "wasm32", allow(unsafe_code))]
    #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
    #[must_use]
    pub const extern "C" fn tearleads_wasm_core_version_len() -> usize {
        crate::core_version().len()
    }
}

#[cfg(any(target_arch = "wasm32", test))]
pub use wasm_abi::{
    tearleads_wasm_alloc, tearleads_wasm_core_version_len, tearleads_wasm_core_version_ptr,
    tearleads_wasm_dispatch, tearleads_wasm_free, tearleads_wasm_result_len,
};

#[cfg(test)]
mod tests {
    use tearleads_proto::Message as _;
    #[cfg(not(feature = "page-only"))]
    use tearleads_proto::client::v1::{GetEngineInfoRequest, GetEngineInfoResponse};
    use tearleads_proto::v1::{
        ErrorCode, PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response,
    };
    use tearleads_proto::viewmodels::v1::{
        AppRuntimeEffect, AppRuntimeEventKind, AppRuntimeStatus, TransitionAppRuntimeRequest,
        TransitionAppRuntimeResponse,
    };
    #[cfg(not(feature = "page-only"))]
    use tearleads_proto::viewmodels::v1::{
        CreateViewModelSessionRequest, CreateViewModelSessionResponse,
        DisposeViewModelSessionRequest, DisposeViewModelSessionResponse,
    };

    use super::*;

    fn call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        method: &str,
        request: &Req,
    ) -> Resp {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: request.encode_to_vec(),
        };
        let encoded = dispatch(envelope.encode_to_vec());
        let response = RpcResponse::decode(encoded.as_slice()).unwrap();
        match &response.result {
            Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
            other => panic!("expected payload response, got {other:?}"),
        }
    }

    #[test]
    fn wasm_dispatch_routes_core_client_and_viewmodel_namespaces() {
        let ping: PingResponse = call(
            "tearleads.core.v1.CoreService/Ping",
            &PingRequest {
                message: "wasm".to_owned(),
            },
        );
        assert_eq!(ping.message, "wasm");
        assert_eq!(core_version(), tearleads_core::CORE_VERSION);

        #[cfg(not(feature = "page-only"))]
        {
            let info: GetEngineInfoResponse = call(
                "tearleads.client.v1.ClientEngineService/GetEngineInfo",
                &GetEngineInfoRequest {},
            );
            assert_eq!(info.supported_ports.len(), 9);

            let created: CreateViewModelSessionResponse = call(
                "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
                &CreateViewModelSessionRequest {
                    scope_key: "wasm-unit-scope".to_owned(),
                },
            );
            let disposed: DisposeViewModelSessionResponse = call(
                "tearleads.viewmodels.v1.ViewModelService/DisposeViewModelSession",
                &DisposeViewModelSessionRequest {
                    session_id: created.session_id,
                    scope_key: "wasm-unit-scope".to_owned(),
                },
            );
            assert!(disposed.disposed);
        }

        #[cfg(feature = "page-only")]
        {
            let envelope = RpcRequest {
                method: "tearleads.core.v1.PqcService/MlDsa87Keygen".to_owned(),
                payload: Vec::new(),
            };
            let encoded = dispatch(envelope.encode_to_vec());
            let response = RpcResponse::decode(encoded.as_slice()).unwrap();
            match &response.result {
                Some(rpc_response::Result::Error(err)) => {
                    assert_eq!(err.code, i32::from(ErrorCode::Unimplemented));
                }
                other => panic!("expected Unimplemented error, got {other:?}"),
            }
        }

        let runtime: TransitionAppRuntimeResponse = call(
            "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime",
            &TransitionAppRuntimeRequest {
                status: AppRuntimeStatus::Keyless.into(),
                generation: 0,
                event_kind: AppRuntimeEventKind::IdentitySelected.into(),
                event_generation: 0,
                has_identity: true,
            },
        );
        assert_eq!(runtime.status, i32::from(AppRuntimeStatus::OpeningEngine));
        assert_eq!(runtime.effect, i32::from(AppRuntimeEffect::OpenEngine));
        assert_eq!(runtime.generation, 1);
    }

    #[test]
    #[allow(unsafe_code)]
    fn raw_wasm_abi_round_trips_and_handles_empty_or_null_inputs() {
        let version_ptr = wasm_abi::tearleads_wasm_core_version_ptr();
        let version_len = wasm_abi::tearleads_wasm_core_version_len();
        let version_bytes = unsafe { core::slice::from_raw_parts(version_ptr, version_len) };
        assert_eq!(
            core::str::from_utf8(version_bytes).unwrap(),
            tearleads_core::CORE_VERSION
        );

        // Zero-length allocation returns null and freeing null is a no-op.
        assert!(wasm_abi::tearleads_wasm_alloc(0).is_null());
        unsafe { wasm_abi::tearleads_wasm_free(core::ptr::null_mut(), 0) };
        unsafe { wasm_abi::tearleads_wasm_free(core::ptr::null_mut(), 16) };

        // Normal alloc -> write -> dispatch -> read -> free round-trip.
        let envelope = RpcRequest {
            method: "tearleads.core.v1.CoreService/Ping".to_owned(),
            payload: PingRequest {
                message: "abi-direct".to_owned(),
            }
            .encode_to_vec(),
        }
        .encode_to_vec();
        let req_ptr = wasm_abi::tearleads_wasm_alloc(envelope.len());
        assert!(!req_ptr.is_null());
        unsafe {
            core::ptr::copy_nonoverlapping(envelope.as_ptr(), req_ptr, envelope.len());
        }
        let resp_ptr = unsafe { wasm_abi::tearleads_wasm_dispatch(req_ptr, envelope.len()) };
        let resp_len = wasm_abi::tearleads_wasm_result_len();
        assert!(!resp_ptr.is_null());
        assert!(resp_len > 0);
        let resp_bytes = unsafe { core::slice::from_raw_parts(resp_ptr, resp_len) }.to_vec();
        unsafe { wasm_abi::tearleads_wasm_free(resp_ptr, resp_len) };

        let rpc_resp = RpcResponse::decode(resp_bytes.as_slice()).unwrap();
        let Some(rpc_response::Result::Payload(payload)) = &rpc_resp.result else {
            panic!("expected payload response");
        };
        let ping = PingResponse::decode(payload.as_slice()).unwrap();
        assert_eq!(ping.message, "abi-direct");

        // Null pointer with non-zero length returns a structured InvalidArgument error.
        let err_ptr = unsafe { wasm_abi::tearleads_wasm_dispatch(core::ptr::null_mut(), 8) };
        let err_len = wasm_abi::tearleads_wasm_result_len();
        assert!(!err_ptr.is_null());
        let err_bytes = unsafe { core::slice::from_raw_parts(err_ptr, err_len) }.to_vec();
        unsafe { wasm_abi::tearleads_wasm_free(err_ptr, err_len) };
        let err_resp = RpcResponse::decode(err_bytes.as_slice()).unwrap();
        match &err_resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
            }
            other => panic!("expected InvalidArgument response, got {other:?}"),
        }

        // Over-capacity Vec shrinks into an exact Box<[u8]> and zeroizes the spare allocation.
        let mut oversized = Vec::with_capacity(64);
        oversized.extend_from_slice(b"wasm-secret");
        assert!(oversized.capacity() > oversized.len());
        let exact = wasm_abi::into_exact_boxed_slice(oversized);
        assert_eq!(&*exact, b"wasm-secret");
        let raw = Box::into_raw(exact).cast::<u8>();
        unsafe { wasm_abi::tearleads_wasm_free(raw, 11) };
    }

    #[test]
    fn ffi_crate_lint_tables_match_workspace_except_unsafe_code() {
        use std::collections::BTreeMap;
        use std::fs;
        use std::path::PathBuf;

        fn parse_lint_section(toml: &str, header: &str) -> BTreeMap<String, String> {
            let mut in_section = false;
            let mut entries = BTreeMap::new();
            for line in toml.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if trimmed.starts_with('[') {
                    in_section = trimmed == header;
                    continue;
                }
                if in_section && let Some((key, value)) = trimmed.split_once('=') {
                    entries.insert(key.trim().to_owned(), value.trim().to_owned());
                }
            }
            entries
        }

        let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let root_toml = fs::read_to_string(workspace_root.join("Cargo.toml")).unwrap();
        let mut expected_rust = parse_lint_section(&root_toml, "[workspace.lints.rust]");
        assert_eq!(
            expected_rust.insert("unsafe_code".to_owned(), "\"deny\"".to_owned()),
            Some("\"forbid\"".to_owned())
        );
        let expected_clippy = parse_lint_section(&root_toml, "[workspace.lints.clippy]");
        assert!(!expected_clippy.is_empty());

        for crate_dir in [
            "crates/tearleads-wasm",
            "crates/tearleads-native",
            "crates/tearleads-bench",
        ] {
            let crate_toml =
                fs::read_to_string(workspace_root.join(crate_dir).join("Cargo.toml")).unwrap();
            assert_eq!(
                parse_lint_section(&crate_toml, "[lints.rust]"),
                expected_rust,
                "{crate_dir}/Cargo.toml [lints.rust] drifted from workspace Cargo.toml"
            );
            assert_eq!(
                parse_lint_section(&crate_toml, "[lints.clippy]"),
                expected_clippy,
                "{crate_dir}/Cargo.toml [lints.clippy] drifted from workspace Cargo.toml"
            );
        }
    }
}
