//! Unified C ABI Rust engine handles (`tearleads_native_engine_*`) executing
//! `tearleads-engine-wasm`'s coarse command bus directly over
//! [`NativeSqliteConnection`] and [`NativeBlobBackend`] with zero per-statement
//! JSON round-tripping.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort as _};
use tearleads_engine::blobs::BlobError;
use tearleads_engine_wasm::{
    EngineHostCallbacks, WasmEngineState, dispatch_engine_command_with_state,
    dispatch_engine_proto_with_state,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};
use crate::engine_blobs::NativeBlobBackend;
use crate::sqlite_abi::decode_guard_fn;

/// Native [`EngineHostCallbacks`] adapter bypassing JSON SQL/blob shims via
/// direct overrides over `NativeSqliteConnection` and `NativeBlobBackend`.
struct NativeEngineHost {
    db: Mutex<NativeSqliteConnection>,
    blobs: Mutex<NativeBlobBackend>,
}

impl EngineHostCallbacks for NativeEngineHost {
    fn sql_exec(&self, _request_json: &[u8]) -> Vec<u8> {
        br#"{"ok":false,"kind":"io","message":"native host uses exec_sql_direct"}"#.to_vec()
    }

    fn blob_op(&self, _request_json: &[u8]) -> Vec<u8> {
        br#"{"ok":false,"message":"native host uses *_blob_direct"}"#.to_vec()
    }

    fn now_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        getrandom::fill(dst).map_err(|err| PortError::CryptoFailed(err.to_string()))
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

struct NativeEngineInstance {
    host: NativeEngineHost,
    state: WasmEngineState,
}

struct EngineTable {
    next_id: u64,
    handles: BTreeMap<u64, Arc<Mutex<NativeEngineInstance>>>,
}

impl EngineTable {
    const fn new() -> Self {
        Self {
            next_id: 1,
            handles: BTreeMap::new(),
        }
    }

    fn insert(&mut self, inst: NativeEngineInstance) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.handles.insert(id, Arc::new(Mutex::new(inst)));
        id
    }

    fn get(&self, handle: u64) -> Option<Arc<Mutex<NativeEngineInstance>>> {
        self.handles.get(&handle).cloned()
    }

    fn remove(&mut self, handle: u64) -> Option<Arc<Mutex<NativeEngineInstance>>> {
        self.handles.remove(&handle)
    }
}

static ENGINES: OnceLock<Mutex<EngineTable>> = OnceLock::new();

fn table() -> &'static Mutex<EngineTable> {
    ENGINES.get_or_init(|| Mutex::new(EngineTable::new()))
}

fn register_engine(inst: NativeEngineInstance) -> Result<u64, String> {
    let mut guard = table()
        .lock()
        .map_err(|_| "Native engine registry lock poisoned.".to_owned())?;
    Ok(guard.insert(inst))
}

fn lookup_engine(handle: u64) -> Result<Arc<Mutex<NativeEngineInstance>>, String> {
    let guard = table()
        .lock()
        .map_err(|_| "Native engine registry lock poisoned.".to_owned())?;
    guard
        .get(handle)
        .ok_or_else(|| "Native engine handle is closed or invalid.".to_owned())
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

#[allow(unsafe_code, clippy::too_many_arguments)]
unsafe fn parse_open_persistent_params(
    db_path_ptr: *const u8,
    db_path_len: u64,
    key_ptr: *const u8,
    key_len: u64,
    blob_dir_ptr: *const u8,
    blob_dir_len: u64,
    guard_fn_addr: u64,
) -> Result<OpenPersistentParams, String> {
    // SAFETY: Caller guarantees input pointers are valid for the call duration.
    let db_bytes = unsafe { read_input_slice(db_path_ptr, db_path_len)? };
    let db_path = std::str::from_utf8(db_bytes)
        .map_err(|_| "DB path is not UTF-8.".to_owned())?
        .to_owned();
    // SAFETY: Caller guarantees input pointers are valid for the call duration.
    let blob_bytes = unsafe { read_input_slice(blob_dir_ptr, blob_dir_len)? };
    let blob_dir = std::str::from_utf8(blob_bytes)
        .map_err(|_| "Blob directory path is not UTF-8.".to_owned())?;
    // SAFETY: Caller guarantees input pointers are valid for the call duration.
    let key_bytes = unsafe { read_input_slice(key_ptr, key_len)? };
    let key_array =
        <[u8; 32]>::try_from(key_bytes).map_err(|_| "A store key is 32 bytes.".to_owned())?;
    // SAFETY: Caller guarantees guard callback validity per FFI contract.
    let guard = unsafe { decode_guard_fn(guard_fn_addr)? };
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
            let params = match parse_open_persistent_params(
                db_path_ptr,
                db_path_len,
                key_ptr,
                key_len,
                blob_dir_ptr,
                blob_dir_len,
                guard_fn_addr,
            ) {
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

#[allow(unsafe_code)]
unsafe fn run_native_engine_call<F>(
    handle: u64,
    req_ptr: *const u8,
    req_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
    dispatch: F,
) -> i32
where
    F: FnOnce(&NativeEngineHost, &mut WasmEngineState, &[u8]) -> Vec<u8>,
{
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
            let arc = match lookup_engine(handle) {
                Ok(arc) => arc,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            let Ok(mut inst) = arc.lock() else {
                write_error_json(
                    "invalid",
                    "Native engine instance lock poisoned.",
                    None,
                    out_ptr,
                    out_len,
                );
                return STATUS_ERROR;
            };
            let NativeEngineInstance { host, state } = &mut *inst;
            let resp = dispatch(host, state, req);
            write_output_buffer(resp, out_ptr, out_len);
            STATUS_OK
        })
    }
}

/// Dispatches one JSON engine command envelope (`{"method": "...", "params": ...}`)
/// against an open native engine handle and writes the UTF-8 JSON response.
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
pub unsafe extern "C" fn tearleads_native_engine_call(
    handle: u64,
    req_ptr: *const u8,
    req_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Delegates directly to `run_native_engine_call` under the same contract.
    unsafe {
        run_native_engine_call(
            handle,
            req_ptr,
            req_len,
            out_ptr,
            out_len,
            dispatch_engine_command_with_state,
        )
    }
}

/// Dispatches one binary Protobuf `tearleads.core.v1.RpcRequest` targeting
/// stateful `tearleads.engine.*` services against an open native engine handle
/// and writes the encoded `tearleads.core.v1.RpcResponse` bytes.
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
    // SAFETY: Delegates directly to `run_native_engine_call` under the same contract.
    unsafe {
        run_native_engine_call(
            handle,
            req_ptr,
            req_len,
            out_ptr,
            out_len,
            dispatch_engine_proto_with_state,
        )
    }
}

/// Closes a native engine handle, zeroizing installed session secrets and
/// dropping its SQLite connection and blob backend.
///
/// # Safety
/// Safe to call with any handle value; closing an unknown handle returns an error.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_engine_close(handle: u64) -> i32 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Ok(mut guard) = table().lock() else {
            return STATUS_ERROR;
        };
        let Some(arc) = guard.remove(handle) else {
            return STATUS_ERROR;
        };
        drop(guard);
        let mut inst = arc
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inst.state.clear();
        STATUS_OK
    }))
    .unwrap_or(STATUS_ERROR)
}
