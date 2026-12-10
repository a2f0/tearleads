//! C ABI SQLite connection registry and statement execution entry points.

use std::collections::BTreeMap;
use std::ffi::c_int;
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;
use tearleads_sqlite::{NativeSqliteConnection, NativeSqliteError, RowMode, WriteGuard};
use zeroize::Zeroizing;

use crate::buffer::{
    STATUS_ERROR, STATUS_OK, ffi_guard, read_input_slice, write_error_json, write_output_buffer,
};

struct ConnectionTable {
    next_id: u64,
    handles: BTreeMap<u64, Arc<Mutex<NativeSqliteConnection>>>,
}

impl ConnectionTable {
    const fn new() -> Self {
        Self {
            next_id: 1,
            handles: BTreeMap::new(),
        }
    }

    fn insert(&mut self, conn: NativeSqliteConnection) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.handles.insert(id, Arc::new(Mutex::new(conn)));
        id
    }

    fn get(&self, handle: u64) -> Option<Arc<Mutex<NativeSqliteConnection>>> {
        self.handles.get(&handle).cloned()
    }

    fn remove(&mut self, handle: u64) -> Option<Arc<Mutex<NativeSqliteConnection>>> {
        self.handles.remove(&handle)
    }
}

static CONNECTIONS: OnceLock<Mutex<ConnectionTable>> = OnceLock::new();

fn table() -> &'static Mutex<ConnectionTable> {
    CONNECTIONS.get_or_init(|| Mutex::new(ConnectionTable::new()))
}

#[allow(unsafe_code)]
unsafe fn write_sqlite_error(err: &NativeSqliteError, out_ptr: *mut u64, out_len: *mut u64) -> i32 {
    // SAFETY: Caller supplies valid output pointers (or null).
    unsafe {
        write_error_json(
            err.kind(),
            &err.to_string(),
            err.sqlite_message(),
            out_ptr,
            out_len,
        );
    }
    STATUS_ERROR
}

fn register_connection(conn: NativeSqliteConnection) -> Result<u64, String> {
    let mut guard = table()
        .lock()
        .map_err(|_| "Native SQLite connection registry lock poisoned.".to_owned())?;
    Ok(guard.insert(conn))
}

fn lookup_connection(handle: u64) -> Result<Arc<Mutex<NativeSqliteConnection>>, NativeSqliteError> {
    let guard = table().lock().map_err(|_| {
        NativeSqliteError::InvalidInput(
            "Native SQLite connection registry lock poisoned.".to_owned(),
        )
    })?;
    guard.get(handle).ok_or_else(|| {
        NativeSqliteError::InvalidInput("SQLite connection handle is closed or invalid.".to_owned())
    })
}

fn parse_exec_request(bytes: &[u8]) -> Result<(String, Option<Value>, RowMode), NativeSqliteError> {
    let parsed: Value = serde_json::from_slice(bytes).map_err(|err| {
        NativeSqliteError::InvalidInput(format!("Invalid SQL exec request JSON: {err}"))
    })?;
    let Some(obj) = parsed.as_object() else {
        return Err(NativeSqliteError::InvalidInput(
            "SQL exec request must be a JSON object.".to_owned(),
        ));
    };
    let Some(sql) = obj.get("sql").and_then(Value::as_str) else {
        return Err(NativeSqliteError::InvalidInput(
            "SQL exec request missing string field `sql`.".to_owned(),
        ));
    };
    let row_mode = match obj.get("rowMode").and_then(Value::as_str) {
        None | Some("object") => RowMode::Object,
        Some("array") => RowMode::Array,
        Some(other) => {
            return Err(NativeSqliteError::InvalidInput(format!(
                "Unsupported SQL rowMode: {other}"
            )));
        }
    };
    let bind = obj.get("bind").filter(|val| !val.is_null()).cloned();
    Ok((sql.to_owned(), bind, row_mode))
}

/// Opens a fresh ephemeral in-memory `SQLite3MultipleCiphers` connection.
///
/// # Safety
/// `out_handle`, `out_err_ptr`, and `out_err_len` must be valid writable pointers (or null for error outputs).
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_sqlite_open_memory(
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
            match NativeSqliteConnection::open_memory() {
                Ok(conn) => match register_connection(conn) {
                    Ok(handle) => {
                        *out_handle = handle;
                        STATUS_OK
                    }
                    Err(msg) => {
                        write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                        STATUS_ERROR
                    }
                },
                Err(err) => write_sqlite_error(&err, out_err_ptr, out_err_len),
            }
        })
    }
}

#[allow(unsafe_code)]
pub(crate) unsafe fn decode_guard_fn(guard_fn_addr: u64) -> Result<Option<WriteGuard>, String> {
    if guard_fn_addr == 0 {
        return Ok(None);
    }
    let addr = usize::try_from(guard_fn_addr)
        .map_err(|_| "Write guard callback pointer overflow.".to_owned())?;
    let raw_ptr = ptr::with_exposed_provenance::<()>(addr);
    // SAFETY: Caller passes a valid `extern "C" fn() -> c_int` trampoline pointer
    // that stays alive until `tearleads_native_sqlite_close` returns.
    let callback: extern "C" fn() -> c_int = unsafe { std::mem::transmute(raw_ptr) };
    Ok(Some(Arc::new(move || {
        if callback() == 0 {
            Ok(())
        } else {
            Err("Store write guard refused SQLite I/O.".to_owned())
        }
    })))
}

/// Opens a persistent ChaCha20-encrypted `SQLite3MultipleCiphers` connection.
///
/// If `guard_fn_addr` is non-zero, it must point to an `extern "C" fn() -> i32`
/// callback returning `0` while writes are permitted and non-zero once the
/// store lock is lost; the callback must remain valid until
/// [`tearleads_native_sqlite_close`] returns.
///
/// # Safety
/// `path_ptr`/`path_len` and `key_ptr`/`key_len` must reference valid readable memory for the
/// duration of the call; `out_handle` must be a valid writable pointer.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_sqlite_open_persistent(
    path_ptr: *const u8,
    path_len: u64,
    key_ptr: *const u8,
    key_len: u64,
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
            let path_bytes = match read_input_slice(path_ptr, path_len) {
                Ok(slice) => slice,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    return STATUS_ERROR;
                }
            };
            let Ok(path) = std::str::from_utf8(path_bytes) else {
                write_error_json(
                    "invalid",
                    "Database path is not valid UTF-8.",
                    None,
                    out_err_ptr,
                    out_err_len,
                );
                return STATUS_ERROR;
            };
            let key_bytes = match read_input_slice(key_ptr, key_len) {
                Ok(slice) => slice,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    return STATUS_ERROR;
                }
            };
            let Ok(key_array) = <[u8; 32]>::try_from(key_bytes) else {
                write_error_json(
                    "invalid",
                    "A store key is 32 bytes.",
                    None,
                    out_err_ptr,
                    out_err_len,
                );
                return STATUS_ERROR;
            };
            let guard = match decode_guard_fn(guard_fn_addr) {
                Ok(guard) => guard,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                    return STATUS_ERROR;
                }
            };
            let key = Zeroizing::new(key_array);
            match NativeSqliteConnection::open_persistent_with_guard(path, &key, guard.as_ref()) {
                Ok(conn) => match register_connection(conn) {
                    Ok(handle) => {
                        *out_handle = handle;
                        STATUS_OK
                    }
                    Err(msg) => {
                        write_error_json("invalid", &msg, None, out_err_ptr, out_err_len);
                        STATUS_ERROR
                    }
                },
                Err(err) => write_sqlite_error(&err, out_err_ptr, out_err_len),
            }
        })
    }
}

/// Executes one or more SQL statements on `handle`, returning JSON rows or a JSON error.
///
/// # Safety
/// `req_ptr`/`req_len` must reference valid UTF-8 JSON bytes for the duration of the call;
/// `out_ptr` and `out_len` must be valid writable pointers.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_sqlite_exec(
    handle: u64,
    req_ptr: *const u8,
    req_len: u64,
    out_ptr: *mut u64,
    out_len: *mut u64,
) -> i32 {
    // SAFETY: Guarded FFI entry point reading validated input and writing caller out pointers.
    unsafe {
        ffi_guard(out_ptr, out_len, || {
            let req_bytes = match read_input_slice(req_ptr, req_len) {
                Ok(slice) => slice,
                Err(msg) => {
                    write_error_json("invalid", &msg, None, out_ptr, out_len);
                    return STATUS_ERROR;
                }
            };
            let (sql, bind, row_mode) = match parse_exec_request(req_bytes) {
                Ok(parsed) => parsed,
                Err(err) => return write_sqlite_error(&err, out_ptr, out_len),
            };
            let conn_arc = match lookup_connection(handle) {
                Ok(arc) => arc,
                Err(err) => return write_sqlite_error(&err, out_ptr, out_len),
            };
            let Ok(mut conn) = conn_arc.lock() else {
                write_error_json(
                    "invalid",
                    "SQLite connection lock poisoned.",
                    None,
                    out_ptr,
                    out_len,
                );
                return STATUS_ERROR;
            };
            match conn.exec_json(&sql, bind.as_ref(), row_mode) {
                Ok(rows) => match serde_json::to_vec(&Value::Array(rows)) {
                    Ok(json_bytes) => {
                        write_output_buffer(json_bytes, out_ptr, out_len);
                        STATUS_OK
                    }
                    Err(err) => {
                        write_error_json(
                            "sqlite",
                            &format!("Failed to serialize SQLite rows: {err}"),
                            None,
                            out_ptr,
                            out_len,
                        );
                        STATUS_ERROR
                    }
                },
                Err(err) => write_sqlite_error(&err, out_ptr, out_len),
            }
        })
    }
}

/// Closes a previously opened SQLite connection handle. Calling twice is a no-op.
///
/// Acquires the connection lock and calls [`NativeSqliteConnection::close_now`]
/// synchronously before returning so any write-guard callback registered during
/// open is guaranteed to be deregistered before the host frees its trampoline.
///
/// # Safety
/// Safe to call with any handle value.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_sqlite_close(handle: u64) -> i32 {
    // SAFETY: Guarded FFI entry point with no pointer dereferences.
    unsafe {
        ffi_guard(std::ptr::null_mut(), std::ptr::null_mut(), || {
            let removed = table()
                .lock()
                .ok()
                .and_then(|mut guard| guard.remove(handle));
            if let Some(conn_arc) = removed
                && let Ok(mut conn) = conn_arc.lock()
            {
                conn.close_now();
            }
            STATUS_OK
        })
    }
}
