//! Row values of a SQL result, keyed by column names that every row of the
//! result shares.
//!
//! [`SqlColumns`] reads like the string-keyed map it replaced (`get`, `keys`,
//! `values`, `iter`, ascending key order, the last of two equally named
//! columns wins), but a row owns only its values. The names are allocated
//! once per query in a [`SqlRowLayout`] and shared by reference count.

use std::sync::Arc;

use tearleads_core::canonical::StringMap;

use super::{SqlRow, SqlValue};

/// The values of one row, keyed by column name in ascending order.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SqlColumns {
    /// Ascending and unique.
    names: Arc<[String]>,
    /// `values[i]` is the value of column `names[i]`; both have one length.
    values: Vec<SqlValue>,
}

impl SqlColumns {
    /// Number of columns.
    #[must_use]
    pub fn len(&self) -> usize {
        self.values.len()
    }

    /// Whether the row has no columns.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    /// The value of column `key`.
    #[must_use]
    #[inline(never)]
    pub fn get(&self, key: &str) -> Option<&SqlValue> {
        let idx = self
            .names
            .binary_search_by(|name| name.as_str().cmp(key))
            .ok()?;
        self.values.get(idx)
    }

    /// Whether this row and `other` share one allocation of column names, as
    /// the rows of one result do.
    #[must_use]
    pub fn shares_names_with(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.names, &other.names)
    }

    /// Column names in ascending order.
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.names.iter()
    }

    /// Values in ascending order of their column names.
    pub fn values(&self) -> impl Iterator<Item = &SqlValue> {
        self.values.iter()
    }

    /// Names and values in ascending order of the names.
    pub fn iter(&self) -> impl Iterator<Item = (&String, &SqlValue)> {
        self.names.iter().zip(self.values.iter())
    }
}

impl From<StringMap<SqlValue>> for SqlColumns {
    fn from(map: StringMap<SqlValue>) -> Self {
        let (names, values): (Vec<String>, Vec<SqlValue>) =
            map.into_sorted_vec().into_iter().unzip();
        Self {
            names: names.into(),
            values,
        }
    }
}

impl FromIterator<(String, SqlValue)> for SqlColumns {
    fn from_iter<I: IntoIterator<Item = (String, SqlValue)>>(iter: I) -> Self {
        StringMap::from_pairs(iter).into()
    }
}

impl<'a> IntoIterator for &'a SqlColumns {
    type Item = (&'a String, &'a SqlValue);
    type IntoIter = std::iter::Zip<std::slice::Iter<'a, String>, std::slice::Iter<'a, SqlValue>>;

    fn into_iter(self) -> Self::IntoIter {
        self.names.iter().zip(self.values.iter())
    }
}

impl IntoIterator for SqlColumns {
    type Item = (String, SqlValue);
    type IntoIter = std::vec::IntoIter<(String, SqlValue)>;

    fn into_iter(self) -> Self::IntoIter {
        let pairs: Vec<(String, SqlValue)> = self.names.iter().cloned().zip(self.values).collect();
        pairs.into_iter()
    }
}

/// The column names of one query result and where each is read from.
///
/// Build one per query, then make every row with [`SqlRowLayout::row`].
#[derive(Debug, Clone)]
pub struct SqlRowLayout {
    names: Arc<[String]>,
    /// `sources[i]` is the result column that holds the value of `names[i]`.
    sources: Vec<usize>,
}

impl SqlRowLayout {
    /// Lays out the result columns named `result_columns`, in result order.
    /// Of several columns with one name, the last is kept.
    #[must_use]
    #[inline(never)]
    pub fn new(result_columns: Vec<String>) -> Self {
        // An insertion per column: results have few columns, and this keeps
        // a generic sort out of the WASM engine.
        let mut names: Vec<String> = Vec::with_capacity(result_columns.len());
        let mut sources: Vec<usize> = Vec::with_capacity(result_columns.len());
        for (source, name) in result_columns.into_iter().enumerate() {
            match names.binary_search(&name) {
                Ok(at) => {
                    if let Some(kept) = sources.get_mut(at) {
                        *kept = source;
                    }
                }
                Err(at) => {
                    names.insert(at, name);
                    sources.insert(at, source);
                }
            }
        }
        Self {
            names: names.into(),
            sources,
        }
    }

    /// For each value of a row, in the order [`SqlRowLayout::row`] expects,
    /// the index of the result column to read it from.
    #[must_use]
    pub fn sources(&self) -> &[usize] {
        &self.sources
    }

    /// Makes a row from `cells`, the values of one result row in result
    /// order, and leaves NULL in each cell it took.
    #[must_use]
    #[inline(never)]
    pub fn row_from_cells(&self, cells: &mut [SqlValue]) -> SqlRow {
        let values = self
            .sources
            .iter()
            .map(|&source| {
                cells.get_mut(source).map_or(SqlValue::Null, |cell| {
                    std::mem::replace(cell, SqlValue::Null)
                })
            })
            .collect();
        self.row(values)
    }

    /// Makes a row from `values`, one per entry of [`SqlRowLayout::sources`]
    /// and in that order. Missing values read as [`SqlValue::Null`] and
    /// surplus ones are dropped, so a row always matches its names.
    #[must_use]
    #[inline(never)]
    pub fn row(&self, mut values: Vec<SqlValue>) -> SqlRow {
        values.truncate(self.names.len());
        while values.len() < self.names.len() {
            values.push(SqlValue::Null);
        }
        SqlRow {
            columns: SqlColumns {
                names: Arc::clone(&self.names),
                values,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cells(count: usize) -> Vec<SqlValue> {
        (0..count)
            .map(|idx| SqlValue::Integer(i64::try_from(idx).unwrap()))
            .collect()
    }

    /// The row a `StringMap` filled column by column would have been.
    fn as_map(names: &[&str]) -> StringMap<SqlValue> {
        let mut map = StringMap::new();
        for (name, value) in names.iter().zip(cells(names.len())) {
            let _ = map.insert((*name).to_owned(), value);
        }
        map
    }

    fn as_row(names: &[&str]) -> SqlRow {
        let layout = SqlRowLayout::new(names.iter().map(|name| (*name).to_owned()).collect());
        layout.row_from_cells(&mut cells(names.len()))
    }

    #[test]
    fn row_reads_like_the_string_map_it_replaced() {
        let cases: [&[&str]; 7] = [
            &[],
            &["only"],
            &["b", "a", "c"],
            &["id", "name", "id"],
            &["x", "x", "x", "a"],
            &["Z", "a", "é", "_", "0", "a0", "A"],
            &["count(*)", "t.id", "id", "ID"],
        ];
        for names in cases {
            let map = as_map(names);
            let row = as_row(names);
            assert_eq!(row.columns.len(), map.len(), "{names:?}");
            assert_eq!(row.columns.is_empty(), map.is_empty(), "{names:?}");
            assert_eq!(
                row.columns.keys().collect::<Vec<_>>(),
                map.keys().collect::<Vec<_>>(),
                "{names:?}"
            );
            assert_eq!(
                row.columns.values().collect::<Vec<_>>(),
                map.values().collect::<Vec<_>>(),
                "{names:?}"
            );
            assert_eq!(
                row.columns.iter().collect::<Vec<_>>(),
                map.iter().collect::<Vec<_>>(),
                "{names:?}"
            );
            assert_eq!(
                (&row.columns).into_iter().collect::<Vec<_>>(),
                map.iter().collect::<Vec<_>>(),
                "{names:?}"
            );
            for name in names.iter().chain(&["", "missing", "a ", "i"]) {
                assert_eq!(row.columns.get(name), map.get(name), "{names:?} {name}");
            }
            assert_eq!(row.columns, SqlColumns::from(map.clone()), "{names:?}");
            assert_eq!(
                row.columns.clone().into_iter().collect::<Vec<_>>(),
                map.into_sorted_vec(),
                "{names:?}"
            );
        }
    }

    #[test]
    fn rows_of_one_result_share_their_names() {
        let layout = SqlRowLayout::new(vec!["b".to_owned(), "a".to_owned()]);
        assert_eq!(layout.sources(), [1, 0]);
        let first = layout.row(vec![SqlValue::Integer(1), SqlValue::Integer(2)]);
        let second = layout.row_from_cells(&mut [SqlValue::Integer(2), SqlValue::Integer(1)]);
        assert!(first.columns.shares_names_with(&second.columns));
        assert!(
            !first
                .columns
                .shares_names_with(&first.columns.clone().into_iter().collect())
        );

        assert_eq!(first, second);
        assert_eq!(first.columns.get("a"), Some(&SqlValue::Integer(1)));

        // A row always has one value per name, whatever it is given.
        let short = layout.row(vec![SqlValue::Integer(1)]);
        assert_eq!(short.columns.get("b"), Some(&SqlValue::Null));
        let long = layout.row(cells(5));
        assert_eq!(long.columns.len(), 2);
        let mut narrow = [SqlValue::Integer(7)];
        let from_narrow = layout.row_from_cells(&mut narrow);
        assert_eq!(from_narrow.columns.get("a"), Some(&SqlValue::Null));
        assert_eq!(from_narrow.columns.get("b"), Some(&SqlValue::Integer(7)));
        assert_eq!(narrow, [SqlValue::Null]);

        // Rows compare by names and values, not by which result they are from.
        let pairs = [
            ("a".to_owned(), SqlValue::Integer(1)),
            ("b".to_owned(), SqlValue::Integer(2)),
        ];
        assert_eq!(first.columns, pairs.into_iter().collect::<SqlColumns>());
        assert_eq!(SqlColumns::default(), SqlColumns::from(StringMap::new()));
    }
}
