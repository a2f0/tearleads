//! [`StoragePort`] implementation for [`NativeSqliteConnection`].

use std::ffi::{CStr, c_char, c_int, c_void};

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};

use crate::error::{NativeSqliteError, classify_sqlite_error};
use crate::stmt_cache::{Rest, release_bindings};
use crate::{NativeSqliteConnection, ffi};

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

/// Reads the result column names of `stmt`. Call it only after
/// `sqlite3_step`: a statement reused after a schema change is re-prepared by
/// that step, and its column count and names are stale until then.
#[allow(unsafe_code)]
pub(crate) fn read_column_names(stmt: *mut ffi::sqlite3_stmt) -> Vec<String> {
    // SAFETY: `stmt` is a valid prepared statement.
    let col_count = unsafe { ffi::sqlite3_column_count(stmt) };
    let mut col_names = Vec::with_capacity(usize::try_from(col_count).unwrap_or(0));
    for col in 0..col_count {
        // SAFETY: `col` is in `0..col_count`.
        let ptr = unsafe { ffi::sqlite3_column_name(stmt, col) };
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
    col_names
}

fn read_sql_row(stmt: *mut ffi::sqlite3_stmt, col_names: &[String]) -> SqlRow {
    let mut columns = tearleads_client::ports::StringMap::new();
    for (idx, name) in col_names.iter().enumerate() {
        if let Ok(col) = c_int::try_from(idx) {
            let _ = columns.insert(name.clone(), read_column_sql_value(stmt, col));
        }
    }
    SqlRow { columns }
}

impl StoragePort for NativeSqliteConnection {
    #[allow(unsafe_code)]
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let db = self
            .raw_db()
            .map_err(|err| PortError::Unavailable(err.to_string()))?;
        // SAFETY: Clears thread-local open reason before running statement.
        unsafe {
            ffi::tearleads_sqlite_clear_last_open_reason();
        }
        let Some(mut lease) = self.stmt_cache.lease(db, &query.sql, Rest::Ignore)? else {
            return Ok(SqlQueryResult::default());
        };
        let stmt = lease.raw();
        bind_sql_values(db, stmt, &query.bindings)?;

        // Measure `sqlite3_total_changes64` delta as a "did this statement
        // write" gate so read-only queries and DDL (`CREATE`/`DROP`) report 0
        // rather than inheriting an earlier DML count, then report
        // `sqlite3_changes64` for direct DML row counts matching the browser
        // host (excluding trigger/FK-cascade/FTS5 shadow-table writes).
        // SAFETY: `db` is valid.
        let total_before = unsafe { ffi::sqlite3_total_changes64(db) };

        let mut col_names: Option<Vec<String>> = None;
        let mut rows = Vec::new();
        loop {
            // SAFETY: `stmt` is a valid prepared statement owned by `lease`.
            let step_rc = unsafe { ffi::sqlite3_step(stmt) };
            match step_rc {
                ffi::SQLITE_ROW => {
                    let names = col_names.get_or_insert_with(|| read_column_names(stmt));
                    rows.push(read_sql_row(stmt, names));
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
        lease.mark_reusable();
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
        // SAFETY: Clears thread-local open reason before preparing statement.
        unsafe {
            ffi::tearleads_sqlite_clear_last_open_reason();
        }
        // `Rest::Reject` refuses multi-statement SQL using SQLite's own lexer,
        // so trailing comments/semicolons are allowed while extra statements
        // are refused.
        let Some(mut lease) = self.stmt_cache.lease(db, sql, Rest::Reject)? else {
            return Ok(0);
        };
        let stmt = lease.raw();

        // SAFETY: `stmt` is a valid prepared statement owned by `lease`.
        let is_readonly = unsafe { ffi::sqlite3_stmt_readonly(stmt) != 0 };
        let mut total_affected = 0_u64;
        for bindings in batch_bindings {
            bind_sql_values(db, stmt, bindings)?;
            // SAFETY: `db` is valid.
            let before = if is_readonly {
                0
            } else {
                unsafe { ffi::sqlite3_total_changes64(db) }
            };
            loop {
                // SAFETY: `stmt` is a valid prepared statement owned by `lease`.
                let step_rc = unsafe { ffi::sqlite3_step(stmt) };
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

            // SAFETY: `stmt` is a valid prepared statement owned by `lease`.
            let reset_rc = unsafe { ffi::sqlite3_reset(stmt) };
            if reset_rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(db, reset_rc).into());
            }
            let clear_rc = release_bindings(stmt);
            if clear_rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(db, clear_rc).into());
            }
        }
        lease.mark_reusable();
        Ok(total_affected)
    }
}
