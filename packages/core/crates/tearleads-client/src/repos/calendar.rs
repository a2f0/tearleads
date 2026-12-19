//! Calendar index and external-content FTS5 repositories
//! (`document_calendar_index`, `document_calendar_items`, and paired word +
//! trigram FTS5 virtual tables).

use std::collections::BTreeMap;

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{
    RepoError, exec_sql, opt_text, opt_text_bind, req_bool, req_i64, req_text, run_in_savepoint,
};

/// Calendar index ledger row in `document_calendar_index`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentCalendarIndexEntry {
    /// Local document id.
    pub local_id: String,
    /// Calendar extraction format version.
    pub index_version: i64,
    /// Document `snapshot_end_version` when indexed.
    pub snapshot_end_version: String,
    /// `true` when the document is a calendar source.
    pub is_calendar_source: bool,
    /// Optional calendar color slug.
    pub calendar_color: Option<String>,
    /// Optional one-line description.
    pub calendar_description: Option<String>,
    /// Optional default IANA time zone.
    pub calendar_time_zone: Option<String>,
}

/// Normalized calendar item row in `document_calendar_items`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentCalendarItem {
    /// Local document id the item came from.
    pub local_id: String,
    /// Stable per-document item key (`event:<row_id>`, `field:<key>`, etc.).
    pub item_key: String,
    /// Category (`event`, `expiration`, `birthday`, `todo_due`).
    pub category: String,
    /// Single-line title.
    pub title: String,
    /// Whether all-day (`true`) or timed (`false`).
    pub all_day: bool,
    /// First date (`YYYY-MM-DD`).
    pub start_date: String,
    /// Optional start time (`HH:MM`).
    pub start_time: Option<String>,
    /// Last date (`YYYY-MM-DD`).
    pub end_date: String,
    /// Optional end time (`HH:MM`).
    pub end_time: Option<String>,
    /// Optional IANA time zone.
    pub time_zone: Option<String>,
    /// Single-line location.
    pub location: String,
    /// Notes body.
    pub notes: String,
    /// Recurrence kind (empty for none).
    pub repeat: String,
    /// Recurrence interval (`1..=999`).
    pub repeat_interval: i64,
    /// Optional recurrence end date (`YYYY-MM-DD`).
    pub repeat_until: Option<String>,
    /// Comma-separated sorted exception dates.
    pub exdates: String,
    /// Optional source row id inside the document.
    pub row_id: Option<String>,
}

const FTS_TABLES: [&str; 2] = [
    "document_calendar_items_fts_word",
    "document_calendar_items_fts_trigram",
];

/// Removes the items whose `column` is the one value of each row of `batch`,
/// after removing their entries from both FTS5 tables, which are told the
/// text they indexed from the rows themselves.
fn delete_calendar_items_where<S: StoragePort + ?Sized>(
    tx: &mut S,
    column: &str,
    batch: &[Vec<SqlValue>],
) -> Result<(), RepoError> {
    for table in FTS_TABLES {
        let _ = tx.exec_many(
            &format!(
                r#"INSERT INTO "{table}" ("{table}", rowid, title, location, notes)
                   SELECT 'delete', calendar_item_rowid, title, location, notes
                   FROM "document_calendar_items" WHERE {column} = ?1"#
            ),
            batch,
        )?;
    }
    let _ = tx.exec_many(
        &format!(r#"DELETE FROM "document_calendar_items" WHERE {column} = ?1"#),
        batch,
    )?;
    Ok(())
}

/// The stored columns of an item besides its rowid, in the order
/// [`item_bindings`] binds them.
const ITEM_COLUMNS: [&str; 17] = [
    "local_id",
    "item_key",
    "category",
    "title",
    "all_day",
    "start_date",
    "start_time",
    "end_date",
    "end_time",
    "time_zone",
    "location",
    "notes",
    "repeat",
    "repeat_interval",
    "repeat_until",
    "exdates",
    "row_id",
];

/// Where `item_key` is in [`ITEM_COLUMNS`].
const ITEM_KEY: usize = 1;

/// The values `item` is stored as, one per [`ITEM_COLUMNS`] entry.
fn item_bindings(local_id: &str, item: &DocumentCalendarItem) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(local_id.to_owned()),
        SqlValue::Text(item.item_key.clone()),
        SqlValue::Text(item.category.clone()),
        SqlValue::Text(item.title.clone()),
        SqlValue::Integer(i64::from(item.all_day)),
        SqlValue::Text(item.start_date.clone()),
        opt_text_bind(item.start_time.as_deref()),
        SqlValue::Text(item.end_date.clone()),
        opt_text_bind(item.end_time.as_deref()),
        opt_text_bind(item.time_zone.as_deref()),
        SqlValue::Text(item.location.clone()),
        SqlValue::Text(item.notes.clone()),
        SqlValue::Text(item.repeat.clone()),
        SqlValue::Integer(item.repeat_interval),
        opt_text_bind(item.repeat_until.as_deref()),
        SqlValue::Text(item.exdates.clone()),
        opt_text_bind(item.row_id.as_deref()),
    ]
}

/// Inserts `batch` (rows of [`item_bindings`]) and indexes exactly those rows
/// in both FTS5 tables.
fn insert_calendar_items_and_fts<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    batch: &[Vec<SqlValue>],
) -> Result<(), RepoError> {
    if batch.is_empty() {
        return Ok(());
    }
    // A new row takes the rowid after the largest in the table, so the rows
    // inserted here are the ones past it.
    let before = exec_sql(
        tx,
        r#"SELECT COALESCE(MAX(calendar_item_rowid), 0) AS last
           FROM "document_calendar_items""#,
        Vec::new(),
    )?;
    let last = match before.rows.first() {
        Some(row) => req_i64(row, "document_calendar_items", "last")?,
        None => 0,
    };
    let _ = tx.exec_many(
        r#"INSERT INTO "document_calendar_items"
             (local_id, item_key, category, title, all_day, start_date, start_time,
              end_date, end_time, time_zone, location, notes, repeat, repeat_interval,
              repeat_until, exdates, row_id)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"#,
        batch,
    )?;
    for table in FTS_TABLES {
        let _ = exec_sql(
            tx,
            &format!(
                r#"INSERT INTO "{table}" (rowid, title, location, notes)
                   SELECT calendar_item_rowid, title, location, notes
                   FROM "document_calendar_items"
                   WHERE local_id = ?1 AND calendar_item_rowid > ?2"#
            ),
            vec![SqlValue::Text(local_id.to_owned()), SqlValue::Integer(last)],
        )?;
    }
    Ok(())
}

/// Matches stored rows to the `wanted` items (rows of [`item_bindings`]) they
/// are stored exactly as. Returns which rows are kept and which wanted items
/// are already stored. A key is stored once, so no two rows match one item.
fn match_stored_items(stored: &[SqlRow], wanted: &[Vec<SqlValue>]) -> (Vec<bool>, Vec<bool>) {
    // Rows come back in the order of their keys, not of `wanted`, so each is
    // looked up by its key. Of two items with one key only the first can
    // match: the other is left to be inserted, and refused.
    let mut by_key = BTreeMap::new();
    for (at, bindings) in wanted.iter().enumerate() {
        if let Some(SqlValue::Text(key)) = bindings.get(ITEM_KEY) {
            let _ = by_key.entry(key.as_str()).or_insert(at);
        }
    }
    let mut taken = vec![false; wanted.len()];
    let kept = stored
        .iter()
        .map(|row| {
            let Some(SqlValue::Text(key)) = row.columns.get("item_key") else {
                return false;
            };
            let Some(at) = by_key.get(key.as_str()).copied() else {
                return false;
            };
            let same = wanted.get(at).is_some_and(|bindings| {
                ITEM_COLUMNS
                    .iter()
                    .zip(bindings)
                    .all(|(column, value)| row.columns.get(column) == Some(value))
            });
            if let Some(slot) = taken.get_mut(at) {
                *slot = same;
            }
            same
        })
        .collect();
    (kept, taken)
}

/// Removes the stored items of `local_id`, and their FTS5 entries, except
/// those stored exactly as one of `wanted` (rows of [`item_bindings`]).
/// Returns the rows of `wanted` that are not stored, in their order: of two
/// that are the same, one, which fails on insert as it did.
fn remove_stale_calendar_items<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    wanted: Vec<Vec<SqlValue>>,
) -> Result<Vec<Vec<SqlValue>>, RepoError> {
    let sql = if wanted.is_empty() {
        // Nothing to compare: one row says whether there is any to remove.
        r#"SELECT calendar_item_rowid FROM "document_calendar_items" WHERE local_id = ?1 LIMIT 1"#
    } else {
        r#"SELECT calendar_item_rowid, local_id, item_key, category, title, all_day,
                  start_date, start_time, end_date, end_time, time_zone, location, notes,
                  repeat, repeat_interval, repeat_until, exdates, row_id
           FROM "document_calendar_items" WHERE local_id = ?1"#
    };
    let stored = exec_sql(tx, sql, vec![SqlValue::Text(local_id.to_owned())])?;
    let (kept, taken) = match_stored_items(&stored.rows, &wanted);
    if !kept.contains(&true) {
        // Nothing is kept: three statements remove them all.
        if !kept.is_empty() {
            delete_calendar_items_where(
                tx,
                "local_id",
                &[vec![SqlValue::Text(local_id.to_owned())]],
            )?;
        }
    } else if kept.contains(&false) {
        let stale = stored
            .rows
            .iter()
            .zip(kept)
            .filter(|(_, kept)| !kept)
            .map(|(row, _)| {
                Ok(vec![SqlValue::Integer(req_i64(
                    row,
                    "document_calendar_items",
                    "calendar_item_rowid",
                )?)])
            })
            .collect::<Result<Vec<_>, RepoError>>()?;
        delete_calendar_items_where(tx, "calendar_item_rowid", &stale)?;
    }
    Ok(wanted
        .into_iter()
        .zip(taken)
        .filter_map(|(bindings, stored)| (!stored).then_some(bindings))
        .collect())
}

/// Atomically deletes a document's calendar index ledger, items, and paired
/// external-content FTS5 virtual table entries inside one savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn delete_document_calendar<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "delete_doc_calendar", |tx| {
        let _ = remove_stale_calendar_items(tx, local_id, Vec::new())?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_calendar_index" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        Ok(())
    })
}

/// Atomically replaces a document's calendar index ledger, items, and paired
/// external-content FTS5 virtual table entries inside one savepoint.
///
/// Every item's `local_id` must match `index.local_id`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::Storage`],
/// [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn replace_document_calendar<S: StoragePort + ?Sized>(
    storage: &mut S,
    index: &DocumentCalendarIndexEntry,
    items: &[DocumentCalendarItem],
) -> Result<(), RepoError> {
    if let Some(mismatched) = items.iter().find(|item| item.local_id != index.local_id) {
        return Err(RepoError::InvalidInput(format!(
            "calendar item {} has local_id {:?}, expected {:?}",
            mismatched.item_key, mismatched.local_id, index.local_id
        )));
    }
    let wanted = items
        .iter()
        .map(|item| item_bindings(&index.local_id, item))
        .collect();
    run_in_savepoint(storage, "replace_doc_calendar", |tx| {
        let missing = remove_stale_calendar_items(tx, &index.local_id, wanted)?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_calendar_index"
                 (local_id, index_version, snapshot_end_version, is_calendar_source,
                  calendar_color, calendar_description, calendar_time_zone)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
               ON CONFLICT (local_id) DO UPDATE SET
                 index_version = excluded.index_version,
                 snapshot_end_version = excluded.snapshot_end_version,
                 is_calendar_source = excluded.is_calendar_source,
                 calendar_color = excluded.calendar_color,
                 calendar_description = excluded.calendar_description,
                 calendar_time_zone = excluded.calendar_time_zone"#,
            vec![
                SqlValue::Text(index.local_id.clone()),
                SqlValue::Integer(index.index_version),
                SqlValue::Text(index.snapshot_end_version.clone()),
                SqlValue::Integer(i64::from(index.is_calendar_source)),
                opt_text_bind(index.calendar_color.as_deref()),
                opt_text_bind(index.calendar_description.as_deref()),
                opt_text_bind(index.calendar_time_zone.as_deref()),
            ],
        )?;
        insert_calendar_items_and_fts(tx, &index.local_id, &missing)
    })
}

/// Queries non-repeating calendar items overlapping `[start_date, end_date]`
/// plus repeating items whose `start_date <= end_date` and whose
/// `repeat_until` is `NULL` or `>= start_date`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn query_calendar_items_overlapping<S: StoragePort + ?Sized>(
    storage: &mut S,
    start_date: &str,
    end_date: &str,
) -> Result<Vec<DocumentCalendarItem>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, item_key, category, title, all_day, start_date, start_time,
                  end_date, end_time, time_zone, location, notes, repeat, repeat_interval,
                  repeat_until, exdates, row_id
           FROM "document_calendar_items"
           WHERE (repeat = '' AND start_date <= ?2 AND end_date >= ?1)
              OR (repeat <> '' AND start_date <= ?2 AND (repeat_until IS NULL OR repeat_until >= ?1))
           ORDER BY start_date ASC, local_id ASC, item_key ASC"#,
        vec![
            SqlValue::Text(start_date.to_owned()),
            SqlValue::Text(end_date.to_owned()),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok(DocumentCalendarItem {
                local_id: req_text(row, "document_calendar_items", "local_id")?,
                item_key: req_text(row, "document_calendar_items", "item_key")?,
                category: req_text(row, "document_calendar_items", "category")?,
                title: req_text(row, "document_calendar_items", "title")?,
                all_day: req_bool(row, "document_calendar_items", "all_day")?,
                start_date: req_text(row, "document_calendar_items", "start_date")?,
                start_time: opt_text(row, "document_calendar_items", "start_time")?,
                end_date: req_text(row, "document_calendar_items", "end_date")?,
                end_time: opt_text(row, "document_calendar_items", "end_time")?,
                time_zone: opt_text(row, "document_calendar_items", "time_zone")?,
                location: req_text(row, "document_calendar_items", "location")?,
                notes: req_text(row, "document_calendar_items", "notes")?,
                repeat: req_text(row, "document_calendar_items", "repeat")?,
                repeat_interval: req_i64(row, "document_calendar_items", "repeat_interval")?,
                repeat_until: opt_text(row, "document_calendar_items", "repeat_until")?,
                exdates: req_text(row, "document_calendar_items", "exdates")?,
                row_id: opt_text(row, "document_calendar_items", "row_id")?,
            })
        })
        .collect()
}
