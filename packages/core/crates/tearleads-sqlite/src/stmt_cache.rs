//! Bounded per-connection cache of prepared statements, keyed by SQL text.
//!
//! A statement is in exactly one place at a time: in the cache (reset, with
//! no bindings), or checked out in a [`StmtLease`]. A lease returns its
//! statement only from `Drop`, only when its caller reached the end of a
//! successful execution, and only after `sqlite3_reset` succeeded and every
//! parameter was rebound to NULL. Every other exit, including `?`
//! on a bind or step error, finalizes the statement, as the uncached code
//! did. So a cached handle never carries a bound value, a half-stepped
//! cursor, or an error state.
//!
//! Schema changes need no invalidation here: SQLite re-prepares a
//! `sqlite3_prepare_v3` statement from its saved SQL when it is next
//! stepped after the schema changed, and a statement whose re-prepare fails
//! reports that from `sqlite3_step` and is then finalized like any failure.
//! Callers must read the column count and names only after the first step,
//! since both are stale until that re-prepare.

use std::ffi::{CString, c_char, c_int, c_uint};
use std::ptr;

use tearleads_client::ports::SqlRowLayout;

use crate::error::{NativeSqliteError, classify_sqlite_error};
use crate::storage_port::read_column_names;
use crate::{RawStmt, ffi};

/// Most statements one connection keeps prepared.
pub(crate) const STATEMENT_CACHE_CAPACITY: usize = 128;

/// Longest SQL text kept as a cache key; bounds the cache's own memory to
/// `STATEMENT_CACHE_CAPACITY * MAX_CACHED_SQL_BYTES`.
pub(crate) const MAX_CACHED_SQL_BYTES: usize = 4096;

/// First keywords of statements worth keeping: queries, DML, and transaction
/// control. DDL, `PRAGMA`, `ATTACH`, `VACUUM`, and anything else run once or
/// reconfigure the connection, so they are prepared and finalized per call.
const CACHEABLE_VERBS: [&str; 12] = [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "REPLACE",
    "WITH",
    "SAVEPOINT",
    "RELEASE",
    "ROLLBACK",
    "BEGIN",
    "COMMIT",
    "END",
];

/// What to do with SQL that follows the first statement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Rest {
    /// Run the first statement and ignore the rest (`StoragePort::exec`).
    Ignore,
    /// Refuse SQL that holds a second statement (`StoragePort::exec_many`).
    Reject,
}

/// The row layout of a statement and the compile it was read from. SQLite
/// counts how often it compiled a statement again; the column names can
/// change only then.
struct CompiledLayout {
    reprepares: c_int,
    layout: SqlRowLayout,
}

struct Entry {
    sql: Box<str>,
    stmt: RawStmt,
    layout: Option<CompiledLayout>,
    last_used: u64,
}

/// Prepared statements owned by one connection.
pub(crate) struct StatementCache {
    entries: Vec<Entry>,
    clock: u64,
}

impl StatementCache {
    pub(crate) const fn new() -> Self {
        Self {
            entries: Vec::new(),
            clock: 0,
        }
    }

    /// Finalizes every cached statement. The connection calls this before
    /// `sqlite3_close_v2`.
    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub(crate) fn contains(&self, sql: &str) -> bool {
        self.entries.iter().any(|entry| &*entry.sql == sql)
    }

    /// Removes and returns the statement cached for `sql`, so that it cannot
    /// be handed out again until its lease returns it.
    fn take(&mut self, sql: &str) -> Option<Entry> {
        let idx = self.entries.iter().position(|entry| &*entry.sql == sql)?;
        Some(self.entries.swap_remove(idx))
    }

    /// Stores a reset, binding-free statement, finalizing the least recently
    /// used one when the cache is full.
    fn put(&mut self, sql: Box<str>, stmt: RawStmt, layout: Option<CompiledLayout>) {
        if self.entries.len() >= STATEMENT_CACHE_CAPACITY {
            let oldest = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(idx, _)| idx);
            if let Some(idx) = oldest {
                drop(self.entries.swap_remove(idx));
            }
        }
        self.clock = self.clock.wrapping_add(1);
        self.entries.push(Entry {
            sql,
            stmt,
            layout,
            last_used: self.clock,
        });
    }

    /// Checks out the statement cached for `sql`, if there is one. Only SQL
    /// that was a single cacheable statement is ever cached under its own
    /// text, so a hit needs no parsing.
    pub(crate) fn checkout(&mut self, sql: &str) -> Option<StmtLease<'_>> {
        let entry = self.take(sql)?;
        Some(StmtLease::new(
            self,
            entry.stmt,
            Some(entry.sql),
            entry.layout,
        ))
    }

    /// Takes ownership of a freshly prepared statement. `whole_sql` is the
    /// SQL text when the statement is all of it, and makes the statement
    /// eligible for the cache.
    pub(crate) fn adopt(&mut self, stmt: RawStmt, whole_sql: Option<&str>) -> StmtLease<'_> {
        let key = whole_sql
            .filter(|sql| is_cacheable_sql(sql))
            .map(Box::<str>::from);
        StmtLease::new(self, stmt, key, None)
    }

    /// Returns the first statement of `sql`, from the cache or newly
    /// prepared, or `None` when `sql` holds no statement.
    pub(crate) fn lease(
        &mut self,
        db: *mut ffi::sqlite3,
        sql: &str,
        rest: Rest,
    ) -> Result<Option<StmtLease<'_>>, NativeSqliteError> {
        if let Some(entry) = self.take(sql) {
            let lease = StmtLease::new(self, entry.stmt, Some(entry.sql), entry.layout);
            return Ok(Some(lease));
        }
        let Some((stmt, single)) = prepare_first(db, sql, rest)? else {
            return Ok(None);
        };
        Ok(Some(self.adopt(stmt, single.then_some(sql))))
    }
}

/// A checked-out statement. Dropping it finalizes the statement unless
/// [`StmtLease::mark_reusable`] was called, in which case it is reset, its
/// bindings are released, and it goes back to the cache.
pub(crate) struct StmtLease<'cache> {
    cache: &'cache mut StatementCache,
    stmt: *mut ffi::sqlite3_stmt,
    key: Option<Box<str>>,
    layout: Option<CompiledLayout>,
    reusable: bool,
}

impl<'cache> StmtLease<'cache> {
    fn new(
        cache: &'cache mut StatementCache,
        stmt: RawStmt,
        key: Option<Box<str>>,
        layout: Option<CompiledLayout>,
    ) -> Self {
        let mut stmt = stmt;
        Self {
            cache,
            stmt: std::mem::replace(&mut stmt.0, ptr::null_mut()),
            key,
            layout,
            reusable: false,
        }
    }

    /// The row layout of the statement: its column names, read once per
    /// compile and then shared by every row of every later execution. Call
    /// it only after `sqlite3_step`, which is what compiles a statement again
    /// after a schema change; before it the names may be stale.
    #[allow(unsafe_code)]
    pub(crate) fn row_layout(&mut self) -> &SqlRowLayout {
        // SAFETY: `self.stmt` is a live statement handle owned by this lease;
        // the call reads a counter and, with a zero last argument, changes
        // nothing.
        let reprepares =
            unsafe { ffi::sqlite3_stmt_status(self.stmt, ffi::SQLITE_STMTSTATUS_REPREPARE, 0) };
        let stmt = self.stmt;
        let kept = self
            .layout
            .take()
            .filter(|kept| kept.reprepares == reprepares);
        &self
            .layout
            .insert(kept.unwrap_or_else(|| CompiledLayout {
                reprepares,
                layout: SqlRowLayout::new(read_column_names(stmt)),
            }))
            .layout
    }

    /// The statement handle, valid until this lease is dropped.
    pub(crate) const fn raw(&self) -> *mut ffi::sqlite3_stmt {
        self.stmt
    }

    /// Declares that execution finished without error, so the statement may
    /// be kept. Call it last: an earlier return leaves the lease to finalize.
    pub(crate) const fn mark_reusable(&mut self) {
        self.reusable = true;
    }
}

impl Drop for StmtLease<'_> {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // From here `stmt` is finalized when it goes out of scope, unless it
        // is moved into the cache below.
        let stmt = RawStmt(std::mem::replace(&mut self.stmt, ptr::null_mut()));
        let Some(key) = self.key.take() else {
            return;
        };
        if !self.reusable || stmt.0.is_null() {
            return;
        }
        // SAFETY: `stmt.0` is a live statement handle that this lease owns
        // exclusively: it was removed from the cache or just prepared, and
        // nothing else holds the pointer.
        let reset_rc = unsafe { ffi::sqlite3_reset(stmt.0) };
        if reset_rc == ffi::SQLITE_OK && release_bindings(stmt.0) == ffi::SQLITE_OK {
            self.cache.put(key, stmt, self.layout.take());
        }
    }
}

/// Releases every value bound to the reset statement `stmt` by binding NULL
/// in its place, so that no caller data stays on a cached handle. Returns
/// `SQLITE_OK`, or the result code of the first parameter that failed.
///
/// This is `sqlite3_clear_bindings` one parameter at a time. The difference
/// is in what SQLite re-prepares: it compiles a statement again when a
/// rebound parameter might change the query plan, which `sqlite3_bind_null`
/// decides per parameter and old value, while `sqlite3_clear_bindings`
/// assumes it for any statement with such a parameter. With the latter, a
/// reused `WHERE a = ?1 ORDER BY b` was parsed again on every execution.
#[allow(unsafe_code)]
pub(crate) fn release_bindings(stmt: *mut ffi::sqlite3_stmt) -> c_int {
    // SAFETY: `stmt` is a live statement handle owned by the caller.
    let param_count = unsafe { ffi::sqlite3_bind_parameter_count(stmt) };
    for idx in 1..=param_count {
        // SAFETY: `stmt` is live and reset, and `idx` is one of its
        // `1..=param_count` parameters. `sqlite3_bind_null` frees the value
        // the parameter held.
        let rc = unsafe { ffi::sqlite3_bind_null(stmt, idx) };
        if rc != ffi::SQLITE_OK {
            return rc;
        }
    }
    ffi::SQLITE_OK
}

/// `sqlite3_prepare_v3` flags for the first statement of `sql`: persistent
/// when the statement may end up in the cache.
pub(crate) fn prepare_flags(sql: &str) -> c_uint {
    if is_cacheable_sql(sql) {
        ffi::SQLITE_PREPARE_PERSISTENT
    } else {
        0
    }
}

/// Whether `sql` starts with a verb in [`CACHEABLE_VERBS`] and is short
/// enough to keep as a key. SQL that starts with a comment is not cached.
fn is_cacheable_sql(sql: &str) -> bool {
    if sql.len() > MAX_CACHED_SQL_BYTES {
        return false;
    }
    let head = sql.trim_start_matches(|ch: char| ch.is_ascii_whitespace());
    CACHEABLE_VERBS.iter().any(|verb| {
        let (Some(word), Some(after)) = (head.get(..verb.len()), head.get(verb.len()..)) else {
            return false;
        };
        word.eq_ignore_ascii_case(verb)
            && !after
                .bytes()
                .next()
                .is_some_and(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    })
}

pub(crate) fn is_blank_tail(tail: &[u8]) -> bool {
    tail.iter()
        .all(|byte| byte.is_ascii_whitespace() || *byte == b';')
}

/// Prepares the first statement of `sql`. Returns the statement and whether
/// it is all of `sql` (nothing but whitespace and semicolons follows), or
/// `None` when `sql` holds no statement.
#[allow(unsafe_code)]
fn prepare_first(
    db: *mut ffi::sqlite3,
    sql: &str,
    rest: Rest,
) -> Result<Option<(RawStmt, bool)>, NativeSqliteError> {
    let c_sql = CString::new(sql).map_err(|_| {
        NativeSqliteError::InvalidInput("SQL text contains an embedded NUL byte.".to_owned())
    })?;
    let sql_len = c_int::try_from(sql.len()).map_err(|_| {
        NativeSqliteError::InvalidInput("SQL statement exceeds size limit.".to_owned())
    })?;
    let flags = prepare_flags(sql);
    let mut stmt_ptr: *mut ffi::sqlite3_stmt = ptr::null_mut();
    let mut tail_ptr: *const c_char = ptr::null();
    // SAFETY: `db` is an open connection, `c_sql` is NUL-terminated and holds
    // `sql_len` bytes before the terminator, and both out-pointers are valid.
    let rc = unsafe {
        ffi::sqlite3_prepare_v3(
            db,
            c_sql.as_ptr(),
            sql_len,
            flags,
            &raw mut stmt_ptr,
            &raw mut tail_ptr,
        )
    };
    if rc != ffi::SQLITE_OK {
        return Err(classify_sqlite_error(db, rc));
    }
    if stmt_ptr.is_null() {
        return Ok(None);
    }
    let stmt = RawStmt(stmt_ptr);

    let start = c_sql.as_ptr() as usize;
    let tail_offset = (tail_ptr as usize).checked_sub(start);
    let tail_bytes = tail_offset.and_then(|offset| sql.as_bytes().get(offset..));
    let single = tail_bytes.is_some_and(is_blank_tail);
    if rest == Rest::Reject && !single && !tail_ptr.is_null() {
        // Ask SQLite's own lexer whether the rest holds a statement, so that
        // trailing comments are allowed while a second statement is refused.
        let mut extra_ptr: *mut ffi::sqlite3_stmt = ptr::null_mut();
        // SAFETY: `db` is open and `tail_ptr` points into NUL-terminated `c_sql`.
        let tail_rc = unsafe {
            ffi::sqlite3_prepare_v3(db, tail_ptr, -1, 0, &raw mut extra_ptr, ptr::null_mut())
        };
        if tail_rc != ffi::SQLITE_OK {
            return Err(classify_sqlite_error(db, tail_rc));
        }
        if !extra_ptr.is_null() {
            drop(RawStmt(extra_ptr));
            return Err(NativeSqliteError::InvalidInput(
                "exec_many requires a single SQL statement.".to_owned(),
            ));
        }
    }
    Ok(Some((stmt, single)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cacheable_sql_is_a_short_query_dml_or_transaction_statement() {
        for sql in [
            "SELECT 1",
            "  \n\tselect 1",
            "INSERT INTO t VALUES (?)",
            "UPDATE t SET a = ?",
            "DELETE FROM t",
            "REPLACE INTO t VALUES (?)",
            "WITH x AS (SELECT 1) SELECT * FROM x",
            "SAVEPOINT sp",
            "RELEASE SAVEPOINT sp",
            "ROLLBACK TO SAVEPOINT sp",
            "BEGIN",
            "COMMIT",
            "END",
        ] {
            assert!(is_cacheable_sql(sql), "{sql}");
        }
        for sql in [
            "",
            "CREATE TABLE t (a)",
            "ALTER TABLE t ADD COLUMN b",
            "DROP TABLE t",
            "PRAGMA cipher='chacha20'",
            "ATTACH DATABASE 'x' AS y",
            "VACUUM",
            "ANALYZE",
            "REINDEX",
            "SELECTED",
            "END_OF",
            "-- note\nSELECT 1",
            "/* note */ SELECT 1",
            "é SELECT 1",
        ] {
            assert!(!is_cacheable_sql(sql), "{sql}");
        }
        let long = format!("SELECT '{}'", "x".repeat(MAX_CACHED_SQL_BYTES));
        assert!(!is_cacheable_sql(&long));
    }

    #[test]
    fn blank_tail_is_only_whitespace_and_semicolons() {
        assert!(is_blank_tail(b""));
        assert!(is_blank_tail(b" ;\n;\t"));
        assert!(!is_blank_tail(b" -- note"));
        assert!(!is_blank_tail(b"; SELECT 2"));
    }
}
