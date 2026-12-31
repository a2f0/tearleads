//! Unified C ABI Rust engine handles (`tearleads_native_engine_*`) executing
//! `tearleads-runtime`'s stateful command bus directly over
//! [`NativeSqliteConnection`] and [`NativeBlobBackend`] with zero per-statement
//! JSON round-tripping.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort as _};
use tearleads_engine::blobs::BlobError;
use tearleads_runtime::{EngineHostCallbacks, WasmEngineState};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};
use crate::engine_blobs::NativeBlobBackend;
use crate::engine_entry::{NativeEngineInstance, lookup_engine, register_engine, remove_engine};
use crate::sqlite_abi::decode_guard_fn;

/// Native [`EngineHostCallbacks`] adapter bypassing JSON SQL/blob shims via
/// direct overrides over `NativeSqliteConnection` and `NativeBlobBackend`.
pub(crate) struct NativeEngineHost {
    db: Mutex<NativeSqliteConnection>,
    blobs: Mutex<NativeBlobBackend>,
    /// Whether `db` is a file, whose lock SQLite takes around each statement.
    file_backed: bool,
}

impl EngineHostCallbacks for NativeEngineHost {
    fn now_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        getrandom::fill(dst).map_err(|err| PortError::CryptoFailed(err.to_string()))
    }

    fn locks_per_statement(&self) -> bool {
        self.file_backed
    }

    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let mut guard = self
            .db
            .lock()
            .map_err(|_| PortError::Unavailable("native engine SQLite lock poisoned".to_owned()))?;
        guard.exec(query)
    }

    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let guard = self
            .blobs
            .lock()
            .map_err(|_| BlobError::Io("native engine blob lock poisoned".to_owned()))?;
        guard.read(storage_key)
    }

    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        let mut guard = self
            .blobs
            .lock()
            .map_err(|_| BlobError::Io("native engine blob lock poisoned".to_owned()))?;
        guard.write(storage_key, bytes)
    }

    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        let mut guard = self
            .blobs
            .lock()
            .map_err(|_| BlobError::Io("native engine blob lock poisoned".to_owned()))?;
        guard.delete(storage_key)
    }
}

#[cfg(test)]
impl NativeEngineHost {
    pub(crate) fn with_db_for_test<R>(
        &self,
        f: impl FnOnce(&mut NativeSqliteConnection) -> R,
    ) -> R {
        #[allow(clippy::expect_used)]
        let mut guard = self.db.lock().expect("test db lock");
        f(&mut guard)
    }
}

/// Opens an ephemeral in-memory Tearleads native Rust engine handle.
///
/// # Safety
/// `out_handle`, `out_err_ptr`, and `out_err_len` must be valid writable
/// pointers (or null for error outputs).
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_open_memory(
    out_handle: *mut u64,
    out_err_ptr: *mut u64,
    out_err_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point writing only to caller-supplied out pointers.
    unsafe {
        ffi_guard(out_err_ptr, out_err_len, || {
            if out_handle.is_null() {
                write_error_json(
                    "invalid",
                    "Null out_handle pointer.",
                    None,
                    out_err_ptr,
                    out_err_len,
                );
                return STATUS_ERROR;
            }
            let conn = match NativeSqliteConnection::open_memory() {
                Ok(conn) => conn,
                Err(err) => {
                    write_error_json(
                        err.kind(),
                        &err.to_string(),
                        err.sqlite_message(),
                        out_err_ptr,
                        out_err_len,
                    );
                    return STATUS_ERROR;
                }
            };
            let inst = NativeEngineInstance {
                host: NativeEngineHost {
                    db: Mutex::new(conn),
                    blobs: Mutex::new(NativeBlobBackend::memory()),
                    file_backed: false,
                },
                state: WasmEngineState::new(),
            };
            match register_engine(inst) {
                Ok(handle) => {
                    *out_handle = handle;
                    STATUS_OK
                }
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    STATUS_ERROR
                }
            }
        })
    }
}

struct OpenPersistentParams {
    db_path: String,
    blob_dir: PathBuf,
    key: Zeroizing<[u8; 32]>,
    guard: Option<tearleads_sqlite::WriteGuard>,
}

struct RawOpenPersistentParams {
    db_path_ptr: *const u8,
    db_path_len: u64,
    key_ptr: *const u8,
    key_len: u64,
    blob_dir_ptr: *const u8,
    blob_dir_len: u64,
    guard_fn_addr: u64,
}

#[allow(unsafe_code)]
unsafe fn parse_open_persistent_params(
    raw: &RawOpenPersistentParams,
) -> Result<OpenPersistentParams, String> {
    // SAFETY: Caller guarantees input pointers are valid for the call duration.
    let db_bytes = unsafe { read_input_slice(raw.db_path_ptr, raw.db_path_len)? };
    let db_path = std::str::from_utf8(db_bytes)
        .map_err(|_| "DB path is not UTF-8.".to_owned())?
        .to_owned();
    // SAFETY: Caller guarantees input pointers are valid for the call duration.
    let blob_bytes = unsafe { read_input_slice(raw.blob_dir_ptr, raw.blob_dir_len)? };
    let blob_dir = std::str::from_utf8(blob_bytes)
        .map_err(|_| "Blob directory path is not UTF-8.".to_owned())?;
    // SAFETY: Caller guarantees input pointers are valid for the call duration.
    let key_bytes = unsafe { read_input_slice(raw.key_ptr, raw.key_len)? };
    let key_array =
        <[u8; 32]>::try_from(key_bytes).map_err(|_| "A store key is 32 bytes.".to_owned())?;
    // SAFETY: Caller guarantees guard callback validity per FFI contract.
    let guard = unsafe { decode_guard_fn(raw.guard_fn_addr)? };
    Ok(OpenPersistentParams {
        db_path,
        blob_dir: PathBuf::from(blob_dir),
        key: Zeroizing::new(key_array),
        guard,
    })
}

/// Opens a persistent ChaCha20-encrypted SQLite + HMAC-named disk blob
/// Tearleads native Rust engine handle.
///
/// # Safety
/// `db_path_ptr`/`db_path_len`, `key_ptr`/`key_len`, and
/// `blob_dir_ptr`/`blob_dir_len` must reference valid readable memory for the
/// duration of the call; `out_handle` must be a valid writable pointer.
#[allow(unsafe_code, clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_open_persistent(
    db_path_ptr: *const u8,
    db_path_len: u64,
    key_ptr: *const u8,
    key_len: u64,
    blob_dir_ptr: *const u8,
    blob_dir_len: u64,
    guard_fn_addr: u64,
    out_handle: *mut u64,
    out_err_ptr: *mut u64,
    out_err_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated slices and writing caller out pointers.
    unsafe {
        ffi_guard(out_err_ptr, out_err_len, || {
            if out_handle.is_null() {
                write_error_json(
                    "invalid",
                    "Null out_handle pointer.",
                    None,
                    out_err_ptr,
                    out_err_len,
                );
                return STATUS_ERROR;
            }
            let params = match parse_open_persistent_params(&RawOpenPersistentParams {
                db_path_ptr,
                db_path_len,
                key_ptr,
                key_len,
                blob_dir_ptr,
                blob_dir_len,
                guard_fn_addr,
            }) {
                Ok(params) => params,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    return STATUS_ERROR;
                }
            };
            let blobs = match NativeBlobBackend::open_disk(
                params.blob_dir,
                &params.key,
                params.guard.clone(),
            ) {
                Ok(blobs) => blobs,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    return STATUS_ERROR;
                }
            };
            let conn = match NativeSqliteConnection::open_persistent_with_guard(
                &params.db_path,
                &params.key,
                params.guard.as_ref(),
            ) {
                Ok(conn) => conn,
                Err(err) => {
                    write_error_json(
                        err.kind(),
                        &err.to_string(),
                        err.sqlite_message(),
                        out_err_ptr,
                        out_err_len,
                    );
                    return STATUS_ERROR;
                }
            };
            let inst = NativeEngineInstance {
                host: NativeEngineHost {
                    db: Mutex::new(conn),
                    blobs: Mutex::new(blobs),
                    file_backed: true,
                },
                state: WasmEngineState::new(),
            };
            match register_engine(inst) {
                Ok(handle) => {
                    *out_handle = handle;
                    STATUS_OK
                }
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    STATUS_ERROR
                }
            }
        })
    }
}

/// Dispatches one binary Protobuf `tearleads.core.v1.RpcRequest` targeting
/// stateful `tearleads.engine.*` services against an open native engine handle
/// and writes the encoded `tearleads.core.v1.RpcResponse` bytes.
///
/// Mirrors `EngineWasmHost`'s fail-closed trap lifecycle: if a command panics,
/// `ffi_guard` catches the unwind before crossing FFI and the instance mutex
/// remains poisoned until the caller closes and reopens the handle.
///
/// # Safety
/// `req_ptr`/`req_len` must reference readable memory; `out_ptr` and `out_len`
/// must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_proto_call(
    handle: u64,
    req_ptr: *const u8,
    req_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading request bytes and writing output buffer.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let req = match read_input_slice(req_ptr, req_len) {
                Ok(slice) => slice,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            let entry = match lookup_engine(handle) {
                Ok(entry) => entry,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            let proto_guard = match entry.sync_state.begin_proto_call() {
                Ok(g) => g,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            let final_resp = {
                let Ok(mut guard) = entry.instance.lock() else {
                    write_error_json(
                        "invalid",
                        "Native engine instance lock poisoned.",
                        None,
                        out_ptr,
                        out_len,
                    );
                    return STATUS_ERROR;
                };
                let Some(inst) = guard.as_mut() else {
                    write_error_json(
                        "invalid",
                        "Native engine handle is closed.",
                        None,
                        out_ptr,
                        out_len,
                    );
                    return STATUS_ERROR;
                };
                let mut resp = Zeroizing::new(inst.dispatch_raw(req));
                if matches!(
                    crate::sync::proto::peek_rpc_method(req),
                    Some(
                        "tearleads.engine.v1.EngineSyncService/SyncSetOnline"
                            | "tearleads.engine.v1.EngineSyncService/SyncInit"
                            | "tearleads.engine.v1.EngineSyncService/SyncLogout"
                            | "tearleads.engine.v1.EngineSystemService/ClearSession"
                    )
                ) {
                    entry
                        .external_online_epoch
                        .fetch_add(1, std::sync::atomic::Ordering::Release);
                }
                if let Some(driver) = proto_guard.driver.as_ref()
                    && let Some(stripped) = driver.on_proto_call_completed(req, &resp)
                {
                    stripped
                } else {
                    std::mem::take(&mut *resp)
                }
            };
            write_output_buffer(final_resp, out_ptr, out_len);
            STATUS_OK
        })
    }
}

/// Closes a native engine handle, cancelling and awaiting any active background
/// sync pass, shutting down any active native sync driver, zeroizing installed
/// session secrets, and dropping its SQLite connection and blob backend.
///
/// # Safety
/// Safe to call with any handle value; closing an unknown handle returns an error.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_close(handle: u64) -> i32 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Ok(Some(entry)) = remove_engine(handle) else {
            return STATUS_ERROR;
        };
        entry.sync_state.close_and_wait(&entry.events);
        match entry.instance.lock() {
            Ok(mut guard) => {
                if let Some(mut inst) = guard.take() {
                    tearleads_runtime::clear_own_loro_windows_on_clean_close(
                        &inst.host,
                        &inst.state,
                    );
                    inst.state.clear();
                    drop(inst);
                }
            }
            Err(poisoned) => {
                // `release-native` inherits `panic = "abort"` so shipped panics
                // terminate the process immediately (preserving open windows and
                // the host's positive visibility marker). In unwinding/test
                // builds, skip clean-close window deletion when poisoned so the
                // next launch can still attribute the crash.
                if let Some(mut inst) = poisoned.into_inner().take() {
                    inst.state.clear();
                    drop(inst);
                }
            }
        }
        STATUS_OK
    }))
    .unwrap_or(STATUS_ERROR)
}
