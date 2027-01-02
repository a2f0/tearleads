//! Accumulating SQL row column reader that captures the first [`RepoError`]
//! without emitting per-field `?` unwind/drop chains in multi-column decoders.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{
    RepoError, insert_sql, opt_i64, opt_text, query_all, query_first, req_bool, req_i64, req_text,
    run_sql, upsert,
};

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
        let (row, table) = (self.row, self.table);
        self.take_or(|| req_text(row, table, column), String::new())
    }

    #[inline(never)]
    pub(crate) fn opt_text(&mut self, column: &'static str) -> Option<String> {
        let (row, table) = (self.row, self.table);
        self.take_or(|| opt_text(row, table, column), None)
    }

    #[inline(never)]
    pub(crate) fn req_i64(&mut self, column: &'static str) -> i64 {
        let (row, table) = (self.row, self.table);
        self.take_or(|| req_i64(row, table, column), 0)
    }

    #[inline(never)]
    pub(crate) fn opt_i64(&mut self, column: &'static str) -> Option<i64> {
        let (row, table) = (self.row, self.table);
        self.take_or(|| opt_i64(row, table, column), None)
    }

    #[inline(never)]
    pub(crate) fn req_bool(&mut self, column: &'static str) -> bool {
        let (row, table) = (self.row, self.table);
        self.take_or(|| req_bool(row, table, column), false)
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

/// What one column of a row holds.
pub(crate) trait Column: Sized {
    /// Reads `column`.
    fn read(row: &mut RowReader<'_>, column: &'static str) -> Self;
}

impl Column for String {
    fn read(row: &mut RowReader<'_>, column: &'static str) -> Self {
        row.req_text(column)
    }
}

impl Column for Option<String> {
    fn read(row: &mut RowReader<'_>, column: &'static str) -> Self {
        row.opt_text(column)
    }
}

impl Column for i64 {
    fn read(row: &mut RowReader<'_>, column: &'static str) -> Self {
        row.req_i64(column)
    }
}

impl Column for Option<i64> {
    fn read(row: &mut RowReader<'_>, column: &'static str) -> Self {
        row.opt_i64(column)
    }
}

impl Column for bool {
    fn read(row: &mut RowReader<'_>, column: &'static str) -> Self {
        row.req_bool(column)
    }
}

/// A record each field of which is one column of a row.
pub(crate) trait TableRow: Sized {
    /// The table that has the columns.
    const TABLE: &'static str;

    /// The columns, as a statement lists them.
    const COLUMNS: &'static str;

    /// Reads the record, refusing the row at the first column that does not fit.
    fn decode(row: &SqlRow) -> Result<Self, RepoError>;

    /// Reads the first record that `clauses` select, if there is one.
    fn first<S: StoragePort + ?Sized>(
        storage: &mut S,
        clauses: &str,
        bindings: Vec<SqlValue>,
    ) -> Result<Option<Self>, RepoError> {
        let sql = select_sql(Self::TABLE, Self::COLUMNS, clauses);
        query_first(storage, &sql, bindings, Self::decode)
    }

    /// Reads every record that `clauses` select.
    fn all<S: StoragePort + ?Sized>(
        storage: &mut S,
        clauses: &str,
        bindings: Vec<SqlValue>,
    ) -> Result<Vec<Self>, RepoError> {
        let sql = select_sql(Self::TABLE, Self::COLUMNS, clauses);
        query_all(storage, &sql, bindings, Self::decode)
    }
}

/// A record that is written as it is read: it has every column that a new row
/// needs.
pub(crate) trait WritableRow: TableRow {
    /// The fields, in the order of their columns.
    fn bindings(&self) -> Vec<SqlValue>;

    /// The statement that writes a record, whose values are its
    /// [`bindings`](Self::bindings). `insert` is `INSERT`, `INSERT OR IGNORE` or
    /// `INSERT OR REPLACE`, and `clauses` is what follows the values.
    fn insert_sql(insert: &str, clauses: &str) -> String {
        insert_sql(insert, Self::TABLE, Self::COLUMNS, clauses)
    }

    /// Writes the record. `clauses` say what to do with a row that is there
    /// already.
    fn insert<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        clauses: &str,
    ) -> Result<(), RepoError> {
        run_sql(
            storage,
            &Self::insert_sql("INSERT", clauses),
            self.bindings(),
        )
    }

    /// Writes the record over the row with the same `key`, if there is one:
    /// every other column takes the record's value.
    fn upsert<S: StoragePort + ?Sized>(&self, storage: &mut S, key: &str) -> Result<(), RepoError> {
        upsert(storage, Self::TABLE, Self::COLUMNS, key, self.bindings())
    }
}

#[inline(never)]
fn select_sql(table: &str, columns: &str, clauses: &str) -> String {
    format!(r#"SELECT {columns} FROM "{table}" {clauses}"#)
}

/// Makes a record a [`TableRow`]: its table, and its fields in the order in
/// which its statements name their columns. A field whose column has another
/// name says so.
macro_rules! table_row {
    ($record:ident in $table:expr =>
        $first:ident $(= $first_column:literal)? $(, $field:ident $(= $column:literal)?)*) => {
        impl $crate::repos::TableRow for $record {
            const TABLE: &'static str = $table;
            const COLUMNS: &'static str = concat!(
                $crate::repos::table_row!(@column $first $($first_column)?),
                $(", ", $crate::repos::table_row!(@column $field $($column)?)),*
            );

            fn decode(row: &$crate::ports::SqlRow) -> Result<Self, $crate::repos::RepoError> {
                let mut row = $crate::repos::RowReader::new(row, $table);
                let record = Self {
                    $first: $crate::repos::Column::read(
                        &mut row,
                        $crate::repos::table_row!(@column $first $($first_column)?),
                    ),
                    $($field: $crate::repos::Column::read(
                        &mut row,
                        $crate::repos::table_row!(@column $field $($column)?),
                    ),)*
                };
                row.finish(record)
            }
        }
    };
    (@column $field:ident) => { stringify!($field) };
    (@column $field:ident $column:literal) => { $column };
}
pub(crate) use table_row;

/// Makes a record a [`TableRow`] and a [`WritableRow`]. It takes the same as
/// [`table_row!`].
macro_rules! writable_row {
    ($record:ident in $table:expr =>
        $first:ident $(= $first_column:literal)? $(, $field:ident $(= $column:literal)?)*) => {
        $crate::repos::table_row! { $record in $table =>
            $first $(= $first_column)? $(, $field $(= $column)?)*
        }

        impl $crate::repos::WritableRow for $record {
            fn bindings(&self) -> Vec<$crate::ports::SqlValue> {
                $crate::repos::binds![&self.$first $(, &self.$field)*]
            }
        }
    };
}
pub(crate) use writable_row;

#[cfg(test)]
mod tests {
    #![allow(clippy::indexing_slicing, clippy::unwrap_used)]

    use std::cell::Cell;

    use crate::ports::{SqlRow, SqlRowLayout, SqlValue};

    use super::{RepoError, RowReader, TableRow, WritableRow, insert_sql, select_sql};

    /// One field of each type a column can have, one of them under another name.
    #[derive(Debug, Clone, PartialEq)]
    struct Item {
        id: String,
        note: Option<String>,
        size: i64,
        limit: Option<i64>,
        shown: bool,
    }

    writable_row! { Item in "items" => id, note, size, limit = "size_limit", shown }

    fn item_row(mut cells: Vec<SqlValue>) -> SqlRow {
        let names = Item::COLUMNS.split(", ").map(str::to_owned).collect();
        SqlRowLayout::new(names).row_from_cells(&mut cells)
    }

    #[test]
    fn a_record_is_read_back_from_what_it_binds() {
        for (note, limit) in [(None, None), (Some("note".to_owned()), Some(7))] {
            let item = Item {
                id: "item-1".to_owned(),
                note,
                size: 5,
                limit,
                shown: true,
            };
            assert_eq!(Item::decode(&item_row(item.bindings())), Ok(item));
        }
    }

    #[test]
    fn a_record_binds_and_names_its_columns_in_order() {
        let item = Item {
            id: "item-1".to_owned(),
            note: None,
            size: 5,
            limit: Some(7),
            shown: false,
        };
        let text = SqlValue::Text("item-1".to_owned());
        let [size, limit, shown] = [5, 7, 0].map(SqlValue::Integer);
        assert_eq!(item.bindings(), [text, SqlValue::Null, size, limit, shown]);
        assert_eq!(
            select_sql(Item::TABLE, Item::COLUMNS, "WHERE id = ?1"),
            r#"SELECT id, note, size, size_limit, shown FROM "items" WHERE id = ?1"#
        );
        assert_eq!(
            insert_sql(
                "INSERT OR IGNORE",
                Item::TABLE,
                Item::COLUMNS,
                "RETURNING id"
            ),
            r#"INSERT OR IGNORE INTO "items" (id, note, size, size_limit, shown) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id"#
        );
    }

    #[test]
    fn a_record_is_refused_at_its_first_bad_column() {
        let good = [
            SqlValue::Text("item-1".to_owned()),
            SqlValue::Null,
            SqlValue::Integer(5),
            SqlValue::Null,
            SqlValue::Integer(1),
        ];
        let columns = ["id", "note", "size", "size_limit", "shown"];
        for (first, name) in columns.into_iter().enumerate() {
            let mut cells = good.to_vec();
            cells[first..].fill(SqlValue::Blob(vec![1]));
            let refused = Item::decode(&item_row(cells)).unwrap_err();
            assert!(
                matches!(&refused, RepoError::CorruptRow(row)
                    if row.table == "items" && row.column == name),
                "{name}: {refused:?}"
            );
        }
    }

    fn sample_row() -> SqlRow {
        let layout = SqlRowLayout::new(vec![
            "id".to_owned(),
            "bad_text".to_owned(),
            "bad_int".to_owned(),
            "flag".to_owned(),
        ]);
        let mut cells = [
            SqlValue::Text("doc-1".to_owned()),
            SqlValue::Integer(42),
            SqlValue::Text("not-an-int".to_owned()),
            SqlValue::Integer(1),
        ];
        layout.row_from_cells(&mut cells)
    }

    #[test]
    fn captures_first_error_and_skips_later_take_or_closure() {
        let row = sample_row();
        let mut r = RowReader::new(&row, "items");
        let id = r.req_text("id");
        let _first_fail = r.req_text("bad_text");
        let _second_fail = r.req_i64("bad_int");
        let invoked = Cell::new(false);
        let fallback = r.take_or(
            || {
                invoked.set(true);
                Ok(99_i64)
            },
            -1_i64,
        );
        assert_eq!(id, "doc-1");
        assert_eq!(fallback, -1);
        assert!(!invoked.get());
        assert!(matches!(
            r.finish(()),
            Err(RepoError::CorruptRow(row)) if row.table == "items" && row.column == "bad_text"
        ));
    }

    #[test]
    fn take_or_captures_closure_error_when_clean() {
        let row = sample_row();
        let mut r = RowReader::new(&row, "items");
        let flag = r.req_bool("flag");
        let out = r.take_or(|| Err(RepoError::invalid_input("bad sub-field")), 7_i64);
        assert!(flag);
        assert_eq!(out, 7);
        assert_eq!(
            r.finish(()),
            Err(RepoError::InvalidInput("bad sub-field".to_owned()))
        );
    }
}
