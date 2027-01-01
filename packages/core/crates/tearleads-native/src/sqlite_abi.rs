//! C ABI SQLite connection registry and statement execution entry points.

use std::collections::BTreeMap;
use std::ffi::c_int;
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;
use tearleads_sqlite::{NativeSqliteConnection, NativeSqliteError, RowMode, WriteGuard};
use zeroize::Zeroizing;

use crate::buffer::{AbiError, STATUS_OK, answer, ffi_guard, open_handle, read_input_slice};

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
        open_handle(out_handle, out_err_ptr, out_err_len, || {
            Ok(register_connection(NativeSqliteConnection::open_memory()?)?)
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

/// Reads the 32-byte key of a store.
#[allow(unsafe_code)]
pub(crate) unsafe fn read_store_key(
    key_ptr: *const u8,
    key_len: u64,
) -> Result<Zeroizing<[u8; 32]>, String> {
    // SAFETY: Caller guarantees the key is readable for the duration of the call.
    let key = unsafe { read_input_slice(key_ptr, key_len)? };
    <[u8; 32]>::try_from(key)
        .map(Zeroizing::new)
        .map_err(|_| "A store key is 32 bytes.".to_owned())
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
        open_handle(out_handle, out_err_ptr, out_err_len, || {
            let path = std::str::from_utf8(read_input_slice(path_ptr, path_len)?)
                .map_err(|_| AbiError::invalid("Database path is not valid UTF-8."))?;
            let key = read_store_key(key_ptr, key_len)?;
            let guard = decode_guard_fn(guard_fn_addr)?;
            let conn =
                NativeSqliteConnection::open_persistent_with_guard(path, &key, guard.as_ref())?;
            Ok(register_connection(conn)?)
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
        answer(out_ptr, out_len, || {
            let (sql, bind, row_mode) = parse_exec_request(read_input_slice(req_ptr, req_len)?)?;
            let connection = lookup_connection(handle)?;
            let mut conn = connection
                .lock()
                .map_err(|_| AbiError::invalid("SQLite connection lock poisoned."))?;
            let rows = conn.exec_json(&sql, bind.as_ref(), row_mode)?;
            serde_json::to_vec(&Value::Array(rows)).map_err(|err| {
                AbiError::new("sqlite", format!("Failed to serialize SQLite rows: {err}"))
            })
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
