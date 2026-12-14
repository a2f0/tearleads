//! [`StoragePort`] implementation for [`NativeSqliteConnection`].

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};

use crate::error::{NativeSqliteError, classify_sqlite_error};
use crate::{NativeSqliteConnection, RawStmt, ffi};

#[allow(unsafe_code)]
fn bind_sql_values(
    db: *mut ffi::sqlite3,
    stmt: *mut ffi::sqlite3_stmt,
    bindings: &[SqlValue],
) -> Result<(), NativeSqliteError> {
    for (zero_idx, value) in bindings.iter().enumerate() {
        let idx = c_int::try_from(zero_idx + 1).map_err(|_| {
            NativeSqliteError::InvalidInput("SQL bind parameter index overflow.".to_owned())
        })?;
        let rc = match value {
            SqlValue::Null => {
                // SAFETY: `stmt` and `idx` are valid.
                unsafe { ffi::sqlite3_bind_null(stmt, idx) }
            }
            SqlValue::Integer(val) => {
                // SAFETY: `stmt` and `idx` are valid.
                unsafe { ffi::sqlite3_bind_int64(stmt, idx, *val) }
            }
            SqlValue::Real(val) => {
                // SAFETY: `stmt` and `idx` are valid.
                unsafe { ffi::sqlite3_bind_double(stmt, idx, *val) }
            }
            SqlValue::Text(text) => {
                let len = c_int::try_from(text.len()).map_err(|_| {
                    NativeSqliteError::InvalidInput(
                        "SQL text bind exceeds length limit.".to_owned(),
                    )
                })?;
                // SAFETY: `text.as_ptr()` is non-null; `sqlite_transient()` copies immediately.
                unsafe {
                    ffi::sqlite3_bind_text(
                        stmt,
                        idx,
                        text.as_ptr().cast::<c_char>(),
                        len,
                        ffi::sqlite_transient(),
                    )
                }
            }
            SqlValue::Blob(bytes) => {
                let len = c_int::try_from(bytes.len()).map_err(|_| {
                    NativeSqliteError::InvalidInput(
                        "SQL blob bind exceeds length limit.".to_owned(),
                    )
                })?;
                // SAFETY: `bytes.as_ptr()` is non-null; `sqlite_transient()` copies immediately.
                unsafe {
                    ffi::sqlite3_bind_blob(
                        stmt,
                        idx,
                        bytes.as_ptr().cast::<c_void>(),
                        len,
                        ffi::sqlite_transient(),
                    )
                }
            }
        };
        if rc != ffi::SQLITE_OK {
            return Err(classify_sqlite_error(db, rc));
        }
    }
    Ok(())
}

#[allow(unsafe_code)]
fn read_column_sql_value(stmt: *mut ffi::sqlite3_stmt, col: c_int) -> SqlValue {
    // SAFETY: `stmt` is positioned on a row and `col` is in range.
    match unsafe { ffi::sqlite3_column_type(stmt, col) } {
        ffi::SQLITE_INTEGER => {
            // SAFETY: Valid column index on active row.
            SqlValue::Integer(unsafe { ffi::sqlite3_column_int64(stmt, col) })
        }
        ffi::SQLITE_FLOAT => {
            // SAFETY: Valid column index on active row.
            SqlValue::Real(unsafe { ffi::sqlite3_column_double(stmt, col) })
        }
        ffi::SQLITE_TEXT => {
            // SAFETY: Valid column index on active row.
            let ptr = unsafe { ffi::sqlite3_column_text(stmt, col) };
            // SAFETY: Valid column index on active row.
            let len = unsafe { ffi::sqlite3_column_bytes(stmt, col) };
            if ptr.is_null() || len <= 0 {
                SqlValue::Text(String::new())
            } else {
                let byte_len = usize::try_from(len).unwrap_or(0);
                // SAFETY: SQLite guarantees `ptr` points to `byte_len` valid bytes.
                let slice = unsafe { std::slice::from_raw_parts(ptr, byte_len) };
                SqlValue::Text(String::from_utf8_lossy(slice).into_owned())
            }
        }
        ffi::SQLITE_BLOB => {
            // SAFETY: Valid column index on active row.
            let ptr = unsafe { ffi::sqlite3_column_blob(stmt, col) };
            // SAFETY: Valid column index on active row.
            let len = unsafe { ffi::sqlite3_column_bytes(stmt, col) };
            if ptr.is_null() || len <= 0 {
                SqlValue::Blob(Vec::new())
            } else {
                let byte_len = usize::try_from(len).unwrap_or(0);
                // SAFETY: SQLite guarantees `ptr` points to `byte_len` valid bytes.
                let slice = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), byte_len) };
                SqlValue::Blob(slice.to_vec())
            }
        }
        _ => SqlValue::Null,
    }
}

impl StoragePort for NativeSqliteConnection {
    #[allow(unsafe_code)]
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let db = self
            .raw_db()
            .map_err(|err| PortError::Unavailable(err.to_string()))?;
        let c_sql = CString::new(query.sql.as_str()).map_err(|_| {
            PortError::InvalidInput("SQL text contains an embedded NUL byte.".to_owned())
        })?;
        let sql_len = c_int::try_from(query.sql.len())
            .map_err(|_| PortError::InvalidInput("SQL statement exceeds size limit.".to_owned()))?;
        // SAFETY: Clears thread-local open reason before running statement.
        unsafe {
            ffi::tearleads_sqlite_clear_last_open_reason();
        }
        let mut stmt_ptr: *mut ffi::sqlite3_stmt = ptr::null_mut();
        // SAFETY: `db` and `c_sql` are valid.
        let rc = unsafe {
            ffi::sqlite3_prepare_v2(
                db,
                c_sql.as_ptr(),
                sql_len,
                &raw mut stmt_ptr,
                ptr::null_mut(),
            )
        };
        if rc != ffi::SQLITE_OK {
            return Err(classify_sqlite_error(db, rc).into());
        }
        if stmt_ptr.is_null() {
            return Ok(SqlQueryResult::default());
        }
        let stmt = RawStmt(stmt_ptr);
        bind_sql_values(db, stmt.0, &query.bindings)?;

        // Measure `sqlite3_total_changes64` delta as a "did this statement
        // write" gate so read-only queries and DDL (`CREATE`/`DROP`) report 0
        // rather than inheriting an earlier DML count, then report
        // `sqlite3_changes64` for direct DML row counts matching the browser
        // host (excluding trigger/FK-cascade/FTS5 shadow-table writes).
        // SAFETY: `db` is valid.
        let total_before = unsafe { ffi::sqlite3_total_changes64(db) };

        // SAFETY: `stmt.0` is a valid prepared statement.
        let col_count = unsafe { ffi::sqlite3_column_count(stmt.0) };
        let mut col_names = Vec::with_capacity(usize::try_from(col_count).unwrap_or(0));
        for col in 0..col_count {
            // SAFETY: `col` is in `0..col_count`.
            let ptr = unsafe { ffi::sqlite3_column_name(stmt.0, col) };
            let name = if ptr.is_null() {
                format!("col_{col}")
            } else {
                // SAFETY: `ptr` is non-null and NUL-terminated.
                unsafe { CStr::from_ptr(ptr) }
                    .to_string_lossy()
                    .into_owned()
            };
            col_names.push(name);
        }

        let mut rows = Vec::new();
        loop {
            // SAFETY: `stmt.0` is a valid prepared statement.
            let step_rc = unsafe { ffi::sqlite3_step(stmt.0) };
            match step_rc {
                ffi::SQLITE_ROW => {
                    let mut columns = tearleads_client::ports::StringMap::new();
                    for (idx, name) in col_names.iter().enumerate() {
                        if let Ok(col) = c_int::try_from(idx) {
                            let _ =
                                columns.insert(name.clone(), read_column_sql_value(stmt.0, col));
                        }
                    }
                    rows.push(SqlRow { columns });
                }
                ffi::SQLITE_DONE => break,
                _ => return Err(classify_sqlite_error(db, step_rc).into()),
            }
        }

        // SAFETY: `db` is valid.
        let total_after = unsafe { ffi::sqlite3_total_changes64(db) };
        let rows_affected = if total_after > total_before {
            // SAFETY: `db` is valid.
            u64::try_from(unsafe { ffi::sqlite3_changes64(db) }).unwrap_or(0)
        } else {
            0
        };
        Ok(SqlQueryResult {
            rows,
            rows_affected,
        })
    }

    #[allow(unsafe_code)]
    fn exec_many(&mut self, sql: &str, batch_bindings: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        if batch_bindings.is_empty() {
            return Ok(0);
        }
        let db = self
            .raw_db()
            .map_err(|err| PortError::Unavailable(err.to_string()))?;
        let c_sql = CString::new(sql).map_err(|_| {
            PortError::InvalidInput("SQL text contains an embedded NUL byte.".to_owned())
        })?;
        let sql_len = c_int::try_from(sql.len())
            .map_err(|_| PortError::InvalidInput("SQL statement exceeds size limit.".to_owned()))?;
        // SAFETY: Clears thread-local open reason before preparing statement.
        unsafe {
            ffi::tearleads_sqlite_clear_last_open_reason();
        }
        let mut stmt_ptr: *mut ffi::sqlite3_stmt = ptr::null_mut();
        let mut tail_ptr: *const c_char = ptr::null();
        // SAFETY: `db` and `c_sql` are valid.
        let rc = unsafe {
            ffi::sqlite3_prepare_v2(
                db,
                c_sql.as_ptr(),
                sql_len,
                &raw mut stmt_ptr,
                &raw mut tail_ptr,
            )
        };
        if rc != ffi::SQLITE_OK {
            return Err(classify_sqlite_error(db, rc).into());
        }
        if stmt_ptr.is_null() {
            return Ok(0);
        }
        let stmt = RawStmt(stmt_ptr);

        // Reject multi-statement SQL strings using SQLite's own lexer so trailing
        // comments/semicolons are allowed while extra statements are refused.
        if !tail_ptr.is_null() {
            let mut extra_ptr: *mut ffi::sqlite3_stmt = ptr::null_mut();
            // SAFETY: `db` is valid and `tail_ptr` points within NUL-terminated `c_sql`.
            let tail_rc = unsafe {
                ffi::sqlite3_prepare_v2(db, tail_ptr, -1, &raw mut extra_ptr, ptr::null_mut())
            };
            if tail_rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(db, tail_rc).into());
            }
            if !extra_ptr.is_null() {
                drop(RawStmt(extra_ptr));
                return Err(PortError::InvalidInput(
                    "exec_many requires a single SQL statement.".to_owned(),
                ));
            }
        }

        // SAFETY: `stmt.0` is a valid prepared statement.
        let is_readonly = unsafe { ffi::sqlite3_stmt_readonly(stmt.0) != 0 };
        let mut total_affected = 0_u64;
        for bindings in batch_bindings {
            bind_sql_values(db, stmt.0, bindings)?;
            // SAFETY: `db` is valid.
            let before = if is_readonly {
                0
            } else {
                unsafe { ffi::sqlite3_total_changes64(db) }
            };
            loop {
                // SAFETY: `stmt.0` is a valid prepared statement.
                let step_rc = unsafe { ffi::sqlite3_step(stmt.0) };
                match step_rc {
                    ffi::SQLITE_ROW => {}
                    ffi::SQLITE_DONE => break,
                    _ => return Err(classify_sqlite_error(db, step_rc).into()),
                }
            }
            if !is_readonly {
                // SAFETY: `db` is valid.
                let after = unsafe { ffi::sqlite3_total_changes64(db) };
                if after > before {
                    // SAFETY: `db` is valid.
                    let direct = u64::try_from(unsafe { ffi::sqlite3_changes64(db) }).unwrap_or(0);
                    total_affected = total_affected.saturating_add(direct);
                }
            }

            // SAFETY: `stmt.0` is a valid prepared statement.
            let reset_rc = unsafe { ffi::sqlite3_reset(stmt.0) };
            if reset_rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(db, reset_rc).into());
            }
            // SAFETY: `stmt.0` is a valid prepared statement.
            let clear_rc = unsafe { ffi::sqlite3_clear_bindings(stmt.0) };
            if clear_rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(db, clear_rc).into());
            }
        }
        Ok(total_affected)
    }
}
