//! The tables of a backup that hold what this device has verified, and how a restore
//! reads and merges them.

use tearleads_core::canonical::{CanonicalJson, StringSet};

use super::BackupError;
use super::table::{
    BackupRow, BackupSqlValue, BackupTable, ScopeRowMap, finish_backup_table,
    parse_iso_timestamp_ms, project_backup_row,
};

/// One kind of table with security anchors.
pub(super) struct AnchorTable {
    pub(super) name: &'static str,
    /// What an error calls a row.
    pub(super) label: &'static str,
    /// The columns that a table has to have.
    pub(super) columns: &'static [&'static str],
    /// The columns that no two rows agree in.
    pub(super) key: &'static [&'static str],
    pub(super) validate: fn(&BackupRow) -> Result<(), BackupError>,
}

impl AnchorTable {
    fn refused(&self, reason: &str) -> BackupError {
        BackupError::invalid(format!("{} backup {reason}", self.label))
    }

    pub(super) fn invalid_value(&self, column: &str) -> BackupError {
        self.refused(&format!("has an invalid {column} value"))
    }

    pub(super) fn unsupported_value(&self, column: &str) -> BackupError {
        self.refused(&format!("has an unsupported {column} value"))
    }

    /// The text in `column`, which must not be blank.
    pub(super) fn text<'a>(
        &self,
        row: &'a BackupRow,
        column: &str,
    ) -> Result<&'a str, BackupError> {
        match row.get(column) {
            Some(BackupSqlValue::String(text)) if !text.trim().is_empty() => Ok(text),
            _ => Err(self.invalid_value(column)),
        }
    }

    /// The SHA-256 hash in `column`, in lower-case hex.
    pub(super) fn hash<'a>(
        &self,
        row: &'a BackupRow,
        column: &str,
    ) -> Result<&'a str, BackupError> {
        let hash = self.text(row, column)?;
        let hex = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        if hash.len() != 64 || !hash.bytes().all(hex) {
            return Err(self.invalid_value(column));
        }
        Ok(hash)
    }

    /// The positive integer in `column`, up to the largest that JavaScript holds exactly.
    #[allow(clippy::cast_possible_truncation)]
    pub(super) fn positive(&self, row: &BackupRow, column: &str) -> Result<i64, BackupError> {
        const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
        match row.get(column) {
            Some(BackupSqlValue::Number(value))
                if value.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(value) =>
            {
                Ok(*value as i64)
            }
            _ => Err(self.invalid_value(column)),
        }
    }

    /// The time in `column`, in milliseconds since the epoch.
    pub(super) fn time_ms(&self, row: &BackupRow, column: &str) -> Result<i64, BackupError> {
        parse_iso_timestamp_ms(self.text(row, column)?).ok_or_else(|| self.invalid_value(column))
    }

    fn check_columns(&self, table: &BackupTable) -> Result<(), BackupError> {
        if table.name != self.name {
            return Err(self.refused("table name is invalid"));
        }
        let exact: StringSet = table.columns.iter().map(String::as_str).collect();
        let folded = StringSet::from_iter(table.columns.iter().map(|it| it.to_ascii_lowercase()));
        if exact.len() != table.columns.len() || folded.len() != table.columns.len() {
            return Err(self.refused("columns are invalid"));
        }
        match self.columns.iter().find(|&&it| !exact.contains(it)) {
            Some(column) => Err(self.refused(&format!("is missing the {column} column"))),
            None => Ok(()),
        }
    }

    /// Checks `table` and every row of it, and returns the rows by their key.
    #[inline(never)]
    pub(super) fn rows(&self, table: Option<&BackupTable>) -> Result<ScopeRowMap, BackupError> {
        let mut rows = ScopeRowMap::default();
        let Some(table) = table else {
            return Ok(rows);
        };
        self.check_columns(table)?;
        for row in &table.rows {
            (self.validate)(row)?;
            let key = self
                .key
                .iter()
                .map(|column| self.text(row, column).map(CanonicalJson::from))
                .collect::<Result<_, _>>()?;
            let key = CanonicalJson::Array(key).to_canonical_string();
            if rows.contains_key(&key) {
                return Err(self.refused("contains a duplicate scope"));
            }
            rows.insert(key, row.clone());
        }
        Ok(rows)
    }

    /// The rows of this device and those that only the file has.
    ///
    /// Where both have a row, the one of this device stays, unless `both`, which gets it
    /// first and the one of the file second, returns another or refuses the restore.
    #[inline(never)]
    pub(super) fn merge(
        &self,
        current: Option<&BackupTable>,
        restored: Option<&BackupTable>,
        both: fn(&BackupRow, &BackupRow) -> Result<Option<BackupRow>, BackupError>,
    ) -> Result<Option<BackupTable>, BackupError> {
        let Some(template) = current.or(restored) else {
            return Ok(None);
        };
        let mut rows = self.rows(current)?;
        for (key, from_file) in self.rows(restored)?.into_entries() {
            let merged = match rows.get(&key) {
                Some(own) => both(own, &from_file)?
                    .map(|row| project_backup_row(&template.columns, &row, Some(&from_file))),
                None => Some(project_backup_row(&template.columns, &from_file, None)),
            };
            if let Some(row) = merged {
                rows.insert(key, row);
            }
        }
        Ok(Some(finish_backup_table(template, rows.into_rows())))
    }
}
