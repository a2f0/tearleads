//! Minimal C FFI declarations for the statically linked `SQLite3MultipleCiphers`
//! amalgamation and `csrc/tearleads_sqlite_vfs.c`.

#![allow(unsafe_code)]

use std::ffi::{c_char, c_double, c_int, c_uchar, c_uint, c_void};

/// Opaque SQLite database connection handle.
#[repr(C)]
pub(crate) struct sqlite3 {
    _private: [u8; 0],
}

/// Opaque SQLite prepared statement handle.
#[repr(C)]
pub(crate) struct sqlite3_stmt {
    _private: [u8; 0],
}

pub(crate) const SQLITE_OK: c_int = 0;
pub(crate) const SQLITE_BUSY: c_int = 5;
pub(crate) const SQLITE_LOCKED: c_int = 6;
pub(crate) const SQLITE_IOERR: c_int = 10;
pub(crate) const SQLITE_CORRUPT: c_int = 11;
pub(crate) const SQLITE_FULL: c_int = 13;
pub(crate) const SQLITE_CANTOPEN: c_int = 14;
pub(crate) const SQLITE_CONSTRAINT: c_int = 19;
pub(crate) const SQLITE_MISMATCH: c_int = 20;
pub(crate) const SQLITE_MISUSE: c_int = 21;
pub(crate) const SQLITE_NOTADB: c_int = 26;
pub(crate) const SQLITE_ROW: c_int = 100;
pub(crate) const SQLITE_DONE: c_int = 101;

pub(crate) const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
pub(crate) const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;
pub(crate) const SQLITE_OPEN_MEMORY: c_int = 0x0000_0080;
/// Opens the connection in multi-thread mode: SQLite takes no mutex for it,
/// and the caller must never use it from two threads at once.
pub(crate) const SQLITE_OPEN_NOMUTEX: c_int = 0x0000_8000;

pub(crate) const SQLITE_INTEGER: c_int = 1;
pub(crate) const SQLITE_FLOAT: c_int = 2;
pub(crate) const SQLITE_TEXT: c_int = 3;
pub(crate) const SQLITE_BLOB: c_int = 4;

pub(crate) const TEARLEADS_OPEN_REASON_TEMP_FILE: c_int = 1;
pub(crate) const TEARLEADS_OPEN_REASON_SYMLINK_ELOOP: c_int = 2;
pub(crate) const TEARLEADS_OPEN_REASON_LOCK_LOST: c_int = 3;

pub(crate) type TearleadsPathGuardFn = extern "C" fn(*const c_char) -> c_int;
#[cfg(test)]
pub(crate) type TearleadsSyncObserverFn = extern "C" fn(*const c_char);

/// `sqlite3_prepare_v3` flag: the statement will be kept for a long time, so
/// SQLite should not spend its small per-connection lookaside pool on it.
pub(crate) const SQLITE_PREPARE_PERSISTENT: c_uint = 0x01;

/// `sqlite3_stmt_status` counter: times the statement was compiled again.
pub(crate) const SQLITE_STMTSTATUS_REPREPARE: c_int = 5;

/// Returns `SQLITE_TRANSIENT` (`((sqlite3_destructor_type)-1)`), telling SQLite
/// to copy bound text/blob bytes immediately.
#[inline]
pub(crate) fn sqlite_transient() -> Option<unsafe extern "C" fn(*mut c_void)> {
    // SAFETY: SQLite explicitly defines `SQLITE_TRANSIENT` as sentinel pointer `-1`.
    unsafe { std::mem::transmute::<isize, Option<unsafe extern "C" fn(*mut c_void)>>(-1) }
}

unsafe extern "C" {
    pub(crate) fn tearleads_sqlite_init(path_guard: TearleadsPathGuardFn) -> c_int;
    #[cfg(test)]
    pub(crate) fn tearleads_sqlite_set_sync_observer(observer: Option<TearleadsSyncObserverFn>);
    pub(crate) fn tearleads_sqlite_cipher_vfs_name() -> *const c_char;
    pub(crate) fn tearleads_sqlite_take_last_open_reason() -> c_int;
    pub(crate) fn tearleads_sqlite_clear_last_open_reason();

    pub(crate) fn sqlite3_open_v2(
        filename: *const c_char,
        pp_db: *mut *mut sqlite3,
        flags: c_int,
        z_vfs: *const c_char,
    ) -> c_int;
    pub(crate) fn sqlite3_key_v2(
        db: *mut sqlite3,
        z_db_name: *const c_char,
        p_key: *const c_void,
        n_key: c_int,
    ) -> c_int;
    pub(crate) fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
    /// Test-only: the connection's mutex, null for a `NOMUTEX` connection.
    #[cfg(test)]
    pub(crate) fn sqlite3_db_mutex(db: *mut sqlite3) -> *mut c_void;

    pub(crate) fn sqlite3_prepare_v3(
        db: *mut sqlite3,
        z_sql: *const c_char,
        n_byte: c_int,
        prep_flags: c_uint,
        pp_stmt: *mut *mut sqlite3_stmt,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    /// Reads a statement counter such as `SQLITE_STMTSTATUS_REPREPARE`.
    pub(crate) fn sqlite3_stmt_status(stmt: *mut sqlite3_stmt, op: c_int, reset: c_int) -> c_int;
    pub(crate) fn sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int;
    pub(crate) fn sqlite3_reset(stmt: *mut sqlite3_stmt) -> c_int;
    pub(crate) fn sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int;

    pub(crate) fn sqlite3_column_count(stmt: *mut sqlite3_stmt) -> c_int;
    pub(crate) fn sqlite3_column_name(stmt: *mut sqlite3_stmt, n: c_int) -> *const c_char;
    pub(crate) fn sqlite3_column_type(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
    pub(crate) fn sqlite3_column_int64(stmt: *mut sqlite3_stmt, i_col: c_int) -> i64;
    pub(crate) fn sqlite3_column_double(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_double;
    pub(crate) fn sqlite3_column_text(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const c_uchar;
    pub(crate) fn sqlite3_column_blob(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const c_void;
    pub(crate) fn sqlite3_column_bytes(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;

    pub(crate) fn sqlite3_bind_parameter_count(stmt: *mut sqlite3_stmt) -> c_int;
    pub(crate) fn sqlite3_bind_parameter_index(
        stmt: *mut sqlite3_stmt,
        z_name: *const c_char,
    ) -> c_int;
    pub(crate) fn sqlite3_bind_null(stmt: *mut sqlite3_stmt, idx: c_int) -> c_int;
    pub(crate) fn sqlite3_bind_int64(stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
    pub(crate) fn sqlite3_bind_double(stmt: *mut sqlite3_stmt, idx: c_int, val: c_double) -> c_int;
    pub(crate) fn sqlite3_bind_text(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_char,
        n_byte: c_int,
        destructor: Option<unsafe extern "C" fn(*mut c_void)>,
    ) -> c_int;
    pub(crate) fn sqlite3_bind_blob(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_void,
        n_byte: c_int,
        destructor: Option<unsafe extern "C" fn(*mut c_void)>,
    ) -> c_int;

    pub(crate) fn sqlite3_changes64(db: *mut sqlite3) -> i64;
    pub(crate) fn sqlite3_total_changes64(db: *mut sqlite3) -> i64;
    pub(crate) fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
    pub(crate) fn sqlite3_errstr(code: c_int) -> *const c_char;
}
