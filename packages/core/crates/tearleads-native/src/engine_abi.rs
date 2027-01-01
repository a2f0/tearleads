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

use crate::buffer::{AbiError, STATUS_ERROR, STATUS_OK, answer, open_handle, read_input_slice};
use crate::engine_blobs::NativeBlobBackend;
use crate::engine_entry::{NativeEngineInstance, lookup_engine, register_engine, remove_engine};
use crate::sqlite_abi::{decode_guard_fn, read_store_key};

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

fn register(
    conn: NativeSqliteConnection,
    blobs: NativeBlobBackend,
    file_backed: bool,
) -> Result<u64, AbiError> {
    Ok(register_engine(NativeEngineInstance {
        host: NativeEngineHost {
            db: Mutex::new(conn),
            blobs: Mutex::new(blobs),
            file_backed,
        },
        state: WasmEngineState::new(),
    })?)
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
        open_handle(out_handle, out_err_ptr, out_err_len, || {
            let conn = NativeSqliteConnection::open_memory()?;
            register(conn, NativeBlobBackend::memory(), false)
        })
    }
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
        open_handle(out_handle, out_err_ptr, out_err_len, || {
            let db_path = std::str::from_utf8(read_input_slice(db_path_ptr, db_path_len)?)
                .map_err(|_| AbiError::invalid("DB path is not UTF-8."))?;
            let blob_dir = std::str::from_utf8(read_input_slice(blob_dir_ptr, blob_dir_len)?)
                .map_err(|_| AbiError::invalid("Blob directory path is not UTF-8."))?;
            let key = read_store_key(key_ptr, key_len)?;
            let guard = decode_guard_fn(guard_fn_addr)?;
            let blobs = NativeBlobBackend::open_disk(PathBuf::from(blob_dir), &key, guard.clone())?;
            let conn =
                NativeSqliteConnection::open_persistent_with_guard(db_path, &key, guard.as_ref())?;
            register(conn, blobs, true)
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
        answer(out_ptr, out_len, || {
            let req = read_input_slice(req_ptr, req_len)?;
            let entry = lookup_engine(handle)?;
            let proto_guard = entry.sync_state.begin_proto_call()?;
            let mut guard = entry
                .instance
                .lock()
                .map_err(|_| AbiError::invalid("Native engine instance lock poisoned."))?;
            let inst = guard
                .as_mut()
                .ok_or_else(|| AbiError::invalid("Native engine handle is closed."))?;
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
            let stripped = proto_guard
                .driver
                .as_ref()
                .and_then(|driver| driver.on_proto_call_completed(req, &resp));
            Ok(stripped.unwrap_or_else(|| std::mem::take(&mut *resp)))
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
