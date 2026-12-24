//! Typed SQLite backup table/row model, field validators, ISO-8601 timestamp
//! checks, row projection, and security-anchor index merge logic.

use std::collections::BTreeMap;

use tearleads_core::canonical::{CanonicalJson, StringSet};

use super::BackupError;

/// SQL scalar value stored in a `.tbu` backup table row.
#[derive(Debug, Clone, PartialEq)]
pub enum BackupSqlValue {
    /// SQL `NULL`.
    Null,
    /// UTF-8 text column value.
    String(String),
    /// Finite IEEE-754 number (SQLite `INTEGER` or `REAL`).
    Number(f64),
}

/// Ordered column-value pairs preserving both key presence and column order.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct BackupRow {
    /// Fields present on the row object.
    pub fields: Vec<(String, BackupSqlValue)>,
}

impl BackupRow {
    /// Returns the value for `column` if the column key is present on this row.
    #[must_use]
    pub fn get(&self, column: &str) -> Option<&BackupSqlValue> {
        self.fields
            .iter()
            .find(|(key, _)| key == column)
            .map(|(_, value)| value)
    }

    /// Inserts or replaces `column` with `value`, keeping existing position on
    /// update.
    pub fn set(&mut self, column: &str, value: BackupSqlValue) {
        if let Some((_, existing)) = self.fields.iter_mut().find(|(key, _)| key == column) {
            *existing = value;
        } else {
            self.fields.push((column.to_owned(), value));
        }
    }
}

/// One SQLite table snapshot carried in a `.tbu` backup.
#[derive(Debug, Clone, PartialEq)]
pub struct BackupTable {
    /// Table name.
    pub name: String,
    /// `CREATE TABLE` DDL statement.
    pub sql: String,
    /// Ordered column list.
    pub columns: Vec<String>,
    /// Table rows.
    pub rows: Vec<BackupRow>,
}

/// One SQLite index snapshot carried in a `.tbu` backup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupIndex {
    /// Index name.
    pub name: String,
    /// `CREATE [UNIQUE] INDEX` DDL statement.
    pub sql: String,
    /// Target table name.
    pub table_name: String,
}

/// Insertion-ordered map keyed by canonical scope key.
#[derive(Debug, Clone, Default)]
pub(crate) struct ScopeRowMap {
    index_by_key: BTreeMap<String, usize>,
    entries: Vec<(String, BackupRow)>,
}

impl ScopeRowMap {
    pub(crate) fn get(&self, key: &str) -> Option<&BackupRow> {
        self.index_by_key
            .get(key)
            .and_then(|&idx| self.entries.get(idx))
            .map(|(_, row)| row)
    }

    pub(crate) fn contains_key(&self, key: &str) -> bool {
        self.index_by_key.contains_key(key)
    }

    pub(crate) fn insert(&mut self, key: String, row: BackupRow) {
        if let Some(&idx) = self.index_by_key.get(&key) {
            if let Some(slot) = self.entries.get_mut(idx) {
                slot.1 = row;
            }
        } else {
            let idx = self.entries.len();
            self.index_by_key.insert(key.clone(), idx);
            self.entries.push((key, row));
        }
    }

    pub(crate) fn values(&self) -> impl Iterator<Item = &BackupRow> {
        self.entries.iter().map(|(_, row)| row)
    }

    pub(crate) fn into_entries(self) -> Vec<(String, BackupRow)> {
        self.entries
    }

    pub(crate) fn into_rows(self) -> Vec<BackupRow> {
        self.entries.into_iter().map(|(_, row)| row).collect()
    }
}

/// Returns `true` when `name` (ASCII case-insensitive) names one of the 7
/// monotonic security-anchor tables.
#[must_use]
pub fn is_security_anchor_table_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "organization_founders"
            | "principal_grant_retirements"
            | "access_manifest_checkpoints"
            | "principal_policy_checkpoints"
            | "trusted_user_identity_pins"
            | "document_purge_checkpoints"
            | "security_incidents"
    )
}

/// Merges two index lists: security-anchor tables that exist in `current` keep its indexes, and
/// all others get the `restored` ones. A restore does not use this. It keeps the indexes that this
/// version of the app defines, see `own_definitions`.
#[must_use]
pub fn merge_security_anchor_indexes(
    current: &[BackupIndex],
    current_table_names: &[String],
    restored: &[BackupIndex],
) -> Vec<BackupIndex> {
    let current_lower: StringSet = tearleads_core::canonical::StringSet::from_iter(
        current_table_names
            .iter()
            .map(|name| name.to_ascii_lowercase()),
    );
    let is_live_anchor = |index: &BackupIndex| -> bool {
        is_security_anchor_table_name(&index.table_name)
            && current_lower.contains(&index.table_name.to_ascii_lowercase())
    };
    let mut merged = Vec::with_capacity(restored.len() + current.len());
    for index in restored {
        if !is_live_anchor(index) {
            merged.push(index.clone());
        }
    }
    for index in current {
        if is_live_anchor(index) {
            merged.push(index.clone());
        }
    }
    merged
}

pub(crate) fn require_string<'a>(
    row: &'a BackupRow,
    column: &str,
    label: &str,
) -> Result<&'a str, BackupError> {
    match row.get(column) {
        Some(BackupSqlValue::String(text)) if !text.trim().is_empty() => Ok(text.as_str()),
        _ => Err(BackupError::invalid(format!(
            "{label} backup has an invalid {column} value"
        ))),
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub(crate) fn require_positive_integer(
    row: &BackupRow,
    column: &str,
    label: &str,
) -> Result<u64, BackupError> {
    const MAX_SAFE_INT_F64: f64 = 9_007_199_254_740_991.0;
    match row.get(column) {
        Some(BackupSqlValue::Number(value))
            if value.is_finite()
                && value.fract() == 0.0
                && *value >= 1.0
                && *value <= MAX_SAFE_INT_F64 =>
        {
            Ok(*value as u64)
        }
        _ => Err(BackupError::invalid(format!(
            "{label} backup has an invalid {column} value"
        ))),
    }
}

pub(crate) fn require_hash<'a>(
    row: &'a BackupRow,
    column: &str,
    label: &str,
) -> Result<&'a str, BackupError> {
    let value = require_string(row, column, label)?;
    let valid_hex = value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    if !valid_hex {
        return Err(BackupError::invalid(format!(
            "{label} backup has an invalid {column} value"
        )));
    }
    Ok(value)
}

fn parse_ascii_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() {
        return None;
    }
    let mut acc: u32 = 0;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        acc = acc.checked_mul(10)?.checked_add(u32::from(byte - b'0'))?;
    }
    Some(acc)
}

const fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

const fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-to-epoch-days conversion (1970-01-01 = 0).
const fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as i64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Parses an ISO-8601 date or timestamp into UTC milliseconds since Unix epoch.
///
/// Accepts `YYYY-MM-DD` and `YYYY-MM-DD[T ]HH:MM(:SS(.f+))?(Z|[+-]HH:MM)`.
/// Zone-less date-time strings (such as SQLite's `datetime('now')`) are
/// interpreted as UTC; non-ISO formats (such as RFC 2822 strings) are
/// intentionally rejected so timestamp parsing is locale- and runtime-neutral.
#[must_use]
pub fn parse_iso_timestamp_ms(raw: &str) -> Option<i64> {
    let bytes = raw.trim().as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let year = i64::from(parse_ascii_digits(bytes.get(0..4)?)?);
    if bytes.get(4) != Some(&b'-') {
        return None;
    }
    let month = parse_ascii_digits(bytes.get(5..7)?)?;
    if bytes.get(7) != Some(&b'-') {
        return None;
    }
    let day = parse_ascii_digits(bytes.get(8..10)?)?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let day_ms = days_from_civil(year, month, day).checked_mul(86_400_000)?;
    if bytes.len() == 10 {
        return Some(day_ms);
    }

    let sep = *bytes.get(10)?;
    if !matches!(sep, b'T' | b't' | b' ') {
        return None;
    }
    let time_part = bytes.get(11..)?;
    if time_part.len() < 5 || time_part.get(2) != Some(&b':') {
        return None;
    }
    let hour = parse_ascii_digits(time_part.get(0..2)?)?;
    let minute = parse_ascii_digits(time_part.get(3..5)?)?;
    if hour > 23 || minute > 59 {
        return None;
    }
    let mut cursor = 5;
    let mut second: u32 = 0;
    let mut millis: u32 = 0;
    if time_part.get(cursor) == Some(&b':') {
        cursor += 1;
        second = parse_ascii_digits(time_part.get(cursor..cursor + 2)?)?;
        if second > 59 {
            return None;
        }
        cursor += 2;
        if time_part.get(cursor) == Some(&b'.') {
            cursor += 1;
            let frac_start = cursor;
            while time_part.get(cursor).is_some_and(u8::is_ascii_digit) {
                cursor += 1;
            }
            let frac = time_part.get(frac_start..cursor)?;
            if frac.is_empty() {
                return None;
            }
            let d0 = u32::from(*frac.first()? - b'0');
            let d1 = u32::from(frac.get(1).copied().unwrap_or(b'0') - b'0');
            let d2 = u32::from(frac.get(2).copied().unwrap_or(b'0') - b'0');
            millis = d0 * 100 + d1 * 10 + d2;
        }
    }

    let tz = time_part.get(cursor..)?;
    let offset_ms: i64 = match tz {
        [] | [b'Z' | b'z'] => 0,
        [sign @ (b'+' | b'-'), h0, h1, b':', m0, m1] => {
            let tz_h = parse_ascii_digits(&[*h0, *h1])?;
            let tz_m = parse_ascii_digits(&[*m0, *m1])?;
            if tz_h > 23 || tz_m > 59 {
                return None;
            }
            let mag = i64::from(tz_h * 3600 + tz_m * 60) * 1000;
            if *sign == b'+' { mag } else { -mag }
        }
        _ => return None,
    };

    let tod_ms = i64::from(hour * 3_600_000 + minute * 60_000 + second * 1_000 + millis);
    day_ms.checked_add(tod_ms)?.checked_sub(offset_ms)
}

/// Checks whether `value` matches ECMAScript `Date.prototype.toISOString()`
/// (`YYYY-MM-DDTHH:MM:SS.sssZ`).
#[must_use]
pub fn is_canonical_iso_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 24
        && bytes.get(4) == Some(&b'-')
        && bytes.get(7) == Some(&b'-')
        && bytes.get(10) == Some(&b'T')
        && bytes.get(13) == Some(&b':')
        && bytes.get(16) == Some(&b':')
        && bytes.get(19) == Some(&b'.')
        && bytes.get(23) == Some(&b'Z')
        && parse_iso_timestamp_ms(value).is_some()
}

pub(crate) fn require_timestamp_ms(
    row: &BackupRow,
    column: &str,
    label: &str,
) -> Result<i64, BackupError> {
    let value = require_string(row, column, label)?;
    parse_iso_timestamp_ms(value).ok_or_else(|| {
        BackupError::invalid(format!("{label} backup has an invalid {column} value"))
    })
}

pub(crate) fn validate_backup_table_columns(
    table: &BackupTable,
    table_name: &str,
    label: &str,
    required_columns: &[&str],
) -> Result<(), BackupError> {
    if table.name != table_name {
        return Err(BackupError::invalid(format!(
            "{label} backup table name is invalid"
        )));
    }
    let exact: tearleads_core::canonical::StringSet =
        table.columns.iter().map(String::as_str).collect();
    let folded: StringSet = tearleads_core::canonical::StringSet::from_iter(
        table
            .columns
            .iter()
            .map(|column| column.to_ascii_lowercase()),
    );
    if exact.len() != table.columns.len() || folded.len() != table.columns.len() {
        return Err(BackupError::invalid(format!(
            "{label} backup columns are invalid"
        )));
    }
    for &column in required_columns {
        if !exact.contains(column) {
            return Err(BackupError::invalid(format!(
                "{label} backup is missing the {column} column"
            )));
        }
    }
    Ok(())
}

#[must_use]
pub(crate) fn project_backup_row(
    columns: &[String],
    row: &BackupRow,
    fallback: Option<&BackupRow>,
) -> BackupRow {
    let mut fields = Vec::with_capacity(columns.len());
    for column in columns {
        if let Some(value) = row.get(column) {
            fields.push((column.clone(), value.clone()));
        } else if let Some(fb) = fallback
            && let Some(value) = fb.get(column)
        {
            fields.push((column.clone(), value.clone()));
        }
    }
    BackupRow { fields }
}

pub(crate) fn map_backup_rows_by_scope<F>(
    table: &BackupTable,
    label: &str,
    scope_columns: &[&str],
    mut validate_row: F,
) -> Result<ScopeRowMap, BackupError>
where
    F: FnMut(&BackupRow) -> Result<(), BackupError>,
{
    let mut map = ScopeRowMap::default();
    for row in &table.rows {
        validate_row(row)?;
        let mut scope_items = Vec::with_capacity(scope_columns.len());
        for &column in scope_columns {
            let text = require_string(row, column, label)?;
            scope_items.push(CanonicalJson::from(text));
        }
        let key = CanonicalJson::Array(scope_items).to_canonical_string();
        if map.contains_key(&key) {
            return Err(BackupError::invalid(format!(
                "{label} backup contains a duplicate scope"
            )));
        }
        map.insert(key, row.clone());
    }
    Ok(map)
}
