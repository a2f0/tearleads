//! JSON-encoded SQL statement execution for `ExecSqlClientLike` hosts (e.g. Bun CLI).

use std::ffi::{CStr, CString, c_char, c_int};
use std::ptr;

use serde_json::{Map, Number, Value};

use crate::error::{NativeSqliteError, classify_sqlite_error};
use crate::{NativeSqliteConnection, RawStmt, ffi};

/// Row formatting mode for JSON-encoded query results.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowMode {
    /// Each row is a JSON object keyed by column name.
    Object,
    /// Each row is a JSON array of positional column values.
    Array,
}

impl NativeSqliteConnection {
    /// Executes one or more SQL statements and returns collected rows as JSON
    /// objects (`RowMode::Object`) or arrays (`RowMode::Array`).
    ///
    /// # Errors
    /// Returns [`NativeSqliteError`] on invalid SQL/bindings, temp-file refusal,
    /// lock contention, or SQLite runtime error.
    #[allow(unsafe_code)]
    pub fn exec_json(
        &mut self,
        sql: &str,
        bind: Option<&Value>,
        row_mode: RowMode,
    ) -> Result<Vec<Value>, NativeSqliteError> {
        let db = self.raw_db()?;
        if sql.as_bytes().contains(&0) {
            return Err(NativeSqliteError::InvalidInput(
                "SQL text contains an embedded NUL byte.".to_owned(),
            ));
        }
        let c_sql = CString::new(sql).map_err(|_| {
            NativeSqliteError::InvalidInput("SQL text contains an embedded NUL byte.".to_owned())
        })?;

        // SAFETY: Clears any stale thread-local open reason before running statements.
        unsafe {
            ffi::tearleads_sqlite_clear_last_open_reason();
        }

        let mut rows = Vec::new();
        let mut cursor = c_sql.as_ptr();
        let end = c_sql.as_ptr().wrapping_add(sql.len());
        let mut bound_once = false;

        while cursor < end {
            let remaining = end as usize - cursor as usize;
            let remaining_i32 = c_int::try_from(remaining).map_err(|_| {
                NativeSqliteError::InvalidInput("SQL statement exceeds size limit.".to_owned())
            })?;

            let mut stmt_ptr: *mut ffi::sqlite3_stmt = ptr::null_mut();
            let mut tail_ptr: *const c_char = ptr::null();
            // SAFETY: `db` is valid, `cursor` points into `c_sql` with `remaining_i32`
            // bytes remaining before the trailing NUL terminator.
            let rc = unsafe {
                ffi::sqlite3_prepare_v2(
                    db,
                    cursor,
                    remaining_i32,
                    &raw mut stmt_ptr,
                    &raw mut tail_ptr,
                )
            };
            if rc != ffi::SQLITE_OK {
                return Err(classify_sqlite_error(db, rc));
            }

            let next_cursor = if tail_ptr.is_null() || tail_ptr <= cursor {
                end
            } else {
                tail_ptr
            };

            if stmt_ptr.is_null() {
                cursor = next_cursor;
                continue;
            }

            let stmt = RawStmt(stmt_ptr);
            if let Some(bind_val) = bind
                && !bound_once
            {
                bind_json_values(db, stmt.0, bind_val)?;
                bound_once = true;
            }

            collect_json_rows(db, stmt.0, row_mode, &mut rows)?;
            cursor = next_cursor;
        }

        Ok(rows)
    }
}

#[allow(unsafe_code)]
fn bind_json_values(
    db: *mut ffi::sqlite3,
    stmt: *mut ffi::sqlite3_stmt,
    bind: &Value,
) -> Result<(), NativeSqliteError> {
    match bind {
        Value::Array(items) => {
            for (zero_idx, value) in items.iter().enumerate() {
                let idx = c_int::try_from(zero_idx + 1).map_err(|_| {
                    NativeSqliteError::InvalidInput("Bind parameter index overflow.".to_owned())
                })?;
                bind_one_json(db, stmt, idx, value)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (key, value) in map {
                let idx = resolve_named_param_index(stmt, key)?;
                if idx <= 0 {
                    return Err(NativeSqliteError::InvalidInput(format!(
                        "Unknown SQL bind parameter: {key}"
                    )));
                }
                bind_one_json(db, stmt, idx, value)?;
            }
            Ok(())
        }
        Value::Null => Ok(()),
        _ => Err(NativeSqliteError::InvalidInput(
            "SQL bind parameters must be an array or object.".to_owned(),
        )),
    }
}

#[allow(unsafe_code)]
fn resolve_named_param_index(
    stmt: *mut ffi::sqlite3_stmt,
    key: &str,
) -> Result<c_int, NativeSqliteError> {
    let lookup = |candidate: &str| -> Result<c_int, NativeSqliteError> {
        let c_name = CString::new(candidate).map_err(|_| {
            NativeSqliteError::InvalidInput("Bind parameter name contains NUL byte.".to_owned())
        })?;
        // SAFETY: `stmt` and `c_name` are valid.
        Ok(unsafe { ffi::sqlite3_bind_parameter_index(stmt, c_name.as_ptr()) })
    };

    let exact = lookup(key)?;
    if exact > 0 {
        return Ok(exact);
    }
    if !key.starts_with([':', '$', '@']) {
        for prefix in [":", "$", "@"] {
            let prefixed = format!("{prefix}{key}");
            let idx = lookup(&prefixed)?;
            if idx > 0 {
                return Ok(idx);
            }
        }
    }
    Ok(0)
}

#[allow(unsafe_code)]
fn bind_one_json(
    db: *mut ffi::sqlite3,
    stmt: *mut ffi::sqlite3_stmt,
    idx: c_int,
    value: &Value,
) -> Result<(), NativeSqliteError> {
    // SAFETY: `stmt` is a valid prepared statement handle.
    let param_count = unsafe { ffi::sqlite3_bind_parameter_count(stmt) };
    if idx < 1 || idx > param_count {
        return Err(NativeSqliteError::InvalidInput(format!(
            "SQL bind parameter index {idx} is out of range (statement has {param_count})."
        )));
    }
    let rc = match value {
        Value::Null => {
            // SAFETY: `stmt` and `idx` are valid.
            unsafe { ffi::sqlite3_bind_null(stmt, idx) }
        }
        Value::Bool(flag) => {
            // SAFETY: `stmt` and `idx` are valid.
            unsafe { ffi::sqlite3_bind_int64(stmt, idx, i64::from(*flag)) }
        }
        Value::Number(num) => {
            if let Some(int_val) = num.as_i64() {
                // SAFETY: `stmt` and `idx` are valid.
                unsafe { ffi::sqlite3_bind_int64(stmt, idx, int_val) }
            } else if let Some(float_val) = num.as_f64() {
                // SAFETY: `stmt` and `idx` are valid.
                unsafe { ffi::sqlite3_bind_double(stmt, idx, float_val) }
            } else {
                return Err(NativeSqliteError::InvalidInput(
                    "SQL numeric bind value is not representable.".to_owned(),
                ));
            }
        }
        Value::String(text) => {
            let len = c_int::try_from(text.len()).map_err(|_| {
                NativeSqliteError::InvalidInput("SQL string bind exceeds length limit.".to_owned())
            })?;
            // SAFETY: `text.as_ptr()` is always non-null even when empty, and
            // `sqlite_transient()` instructs SQLite to copy `len` bytes immediately.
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
        Value::Array(_) | Value::Object(_) => {
            return Err(NativeSqliteError::InvalidInput(
                "SQL bind values must be null, boolean, number, or string.".to_owned(),
            ));
        }
    };
    if rc != ffi::SQLITE_OK {
        return Err(classify_sqlite_error(db, rc));
    }
    Ok(())
}

#[allow(unsafe_code)]
fn collect_json_rows(
    db: *mut ffi::sqlite3,
    stmt: *mut ffi::sqlite3_stmt,
    row_mode: RowMode,
    out_rows: &mut Vec<Value>,
) -> Result<(), NativeSqliteError> {
    // SAFETY: `stmt` is a valid prepared statement.
    let col_count = unsafe { ffi::sqlite3_column_count(stmt) };
    let col_names = if row_mode == RowMode::Object && col_count > 0 {
        let mut names = Vec::with_capacity(usize::try_from(col_count).unwrap_or(0));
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
            names.push(name);
        }
        names
    } else {
        Vec::new()
    };

    loop {
        // SAFETY: `stmt` is a valid prepared statement.
        let rc = unsafe { ffi::sqlite3_step(stmt) };
        match rc {
            ffi::SQLITE_ROW => match row_mode {
                RowMode::Array => {
                    let mut row = Vec::with_capacity(usize::try_from(col_count).unwrap_or(0));
                    for col in 0..col_count {
                        row.push(read_column_json(stmt, col)?);
                    }
                    out_rows.push(Value::Array(row));
                }
                RowMode::Object => {
                    let mut row = Map::with_capacity(usize::try_from(col_count).unwrap_or(0));
                    for (idx, name) in col_names.iter().enumerate() {
                        if let Ok(col) = c_int::try_from(idx) {
                            row.insert(name.clone(), read_column_json(stmt, col)?);
                        }
                    }
                    out_rows.push(Value::Object(row));
                }
            },
            ffi::SQLITE_DONE => return Ok(()),
            _ => return Err(classify_sqlite_error(db, rc)),
        }
    }
}

/// Largest integer exactly representable as an IEEE-754 double (`2^53 - 1`).
/// All Tearleads client SQLite integer columns (epoch-ms timestamps, counts,
/// sequence numbers, flags) fit comfortably inside this range; rejecting values
/// outside it prevents silent precision loss when returning rows to JavaScript.
const MAX_JS_SAFE_INTEGER: i64 = (1_i64 << 53) - 1;

#[allow(unsafe_code)]
fn read_column_json(stmt: *mut ffi::sqlite3_stmt, col: c_int) -> Result<Value, NativeSqliteError> {
    // SAFETY: `stmt` is positioned on a row and `col` is in range.
    match unsafe { ffi::sqlite3_column_type(stmt, col) } {
        ffi::SQLITE_INTEGER => {
            // SAFETY: Valid column index on active row.
            let int_val = unsafe { ffi::sqlite3_column_int64(stmt, col) };
            if !(-MAX_JS_SAFE_INTEGER..=MAX_JS_SAFE_INTEGER).contains(&int_val) {
                return Err(NativeSqliteError::InvalidInput(format!(
                    "SQLite integer {int_val} exceeds JS Number.MAX_SAFE_INTEGER; cast to TEXT or use StoragePort."
                )));
            }
            Ok(Value::Number(Number::from(int_val)))
        }
        ffi::SQLITE_FLOAT => {
            // SAFETY: Valid column index on active row.
            let float_val = unsafe { ffi::sqlite3_column_double(stmt, col) };
            Ok(Number::from_f64(float_val).map_or(Value::Null, Value::Number))
        }
        ffi::SQLITE_TEXT => {
            // SAFETY: Valid column index on active row.
            let ptr = unsafe { ffi::sqlite3_column_text(stmt, col) };
            // SAFETY: Valid column index on active row.
            let len = unsafe { ffi::sqlite3_column_bytes(stmt, col) };
            if ptr.is_null() || len <= 0 {
                Ok(Value::String(String::new()))
            } else {
                let byte_len = usize::try_from(len).unwrap_or(0);
                // SAFETY: SQLite guarantees `ptr` points to `byte_len` valid bytes.
                let slice = unsafe { std::slice::from_raw_parts(ptr, byte_len) };
                Ok(Value::String(String::from_utf8_lossy(slice).into_owned()))
            }
        }
        ffi::SQLITE_BLOB => Err(NativeSqliteError::InvalidInput(
            "SQLite BLOB result columns are not supported by exec_json; convert with hex() or use StoragePort."
                .to_owned(),
        )),
        _ => Ok(Value::Null),
    }
}
