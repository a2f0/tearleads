//! Accumulating SQL row column reader that captures the first [`RepoError`]
//! without emitting per-field `?` unwind/drop chains in multi-column decoders.

use crate::ports::SqlRow;

use super::{RepoError, opt_i64, opt_text, req_bool, req_i64, req_text};

/// Reads columns from one [`SqlRow`] for `table`, capturing only the first
/// [`RepoError`] and returning empty defaults for subsequent columns so
/// multi-field struct literals do not duplicate per-field drop cleanup.
pub(crate) struct RowReader<'a> {
    row: &'a SqlRow,
    table: &'static str,
    err: Option<RepoError>,
}

impl<'a> RowReader<'a> {
    /// Creates a reader bound to `row` and `table`.
    #[must_use]
    pub(crate) const fn new(row: &'a SqlRow, table: &'static str) -> Self {
        Self {
            row,
            table,
            err: None,
        }
    }

    #[inline(never)]
    pub(crate) fn req_text(&mut self, column: &'static str) -> String {
        if self.err.is_some() {
            return String::new();
        }
        match req_text(self.row, self.table, column) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                String::new()
            }
        }
    }

    #[inline(never)]
    pub(crate) fn opt_text(&mut self, column: &'static str) -> Option<String> {
        if self.err.is_some() {
            return None;
        }
        match opt_text(self.row, self.table, column) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                None
            }
        }
    }

    #[inline(never)]
    pub(crate) fn req_i64(&mut self, column: &'static str) -> i64 {
        if self.err.is_some() {
            return 0;
        }
        match req_i64(self.row, self.table, column) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                0
            }
        }
    }

    #[inline(never)]
    pub(crate) fn opt_i64(&mut self, column: &'static str) -> Option<i64> {
        if self.err.is_some() {
            return None;
        }
        match opt_i64(self.row, self.table, column) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                None
            }
        }
    }

    #[inline(never)]
    pub(crate) fn req_bool(&mut self, column: &'static str) -> bool {
        if self.err.is_some() {
            return false;
        }
        match req_bool(self.row, self.table, column) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                false
            }
        }
    }

    /// Captures a `Result<T, RepoError>` from a sub-decoder, returning `fallback`
    /// if `self` already recorded an error or if `res` is `Err`.
    pub(crate) fn take_or<T>(
        &mut self,
        res: impl FnOnce() -> Result<T, RepoError>,
        fallback: T,
    ) -> T {
        if self.err.is_some() {
            return fallback;
        }
        match res() {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                fallback
            }
        }
    }

    /// Returns `Ok(value)` if no column failed, otherwise the first [`RepoError`].
    pub(crate) fn finish<T>(self, value: T) -> Result<T, RepoError> {
        match self.err {
            Some(err) => Err(err),
            None => Ok(value),
        }
    }
}
