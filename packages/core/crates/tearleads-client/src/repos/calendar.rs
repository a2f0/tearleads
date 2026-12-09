//! Calendar index and external-content FTS5 repositories
//! (`document_calendar_index`, `document_calendar_items`, and paired word +
//! trigram FTS5 virtual tables).

use crate::ports::{SqlValue, StoragePort};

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

fn delete_calendar_item_fts<S: StoragePort + ?Sized>(
    storage: &mut S,
    rowid: i64,
    title: &str,
    location: &str,
    notes: &str,
) -> Result<(), RepoError> {
    for table in [
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        let _ = exec_sql(
            storage,
            &format!(
                r#"INSERT INTO "{table}" ("{table}", rowid, title, location, notes)
                   VALUES ('delete', ?1, ?2, ?3, ?4)"#
            ),
            vec![
                SqlValue::Integer(rowid),
                SqlValue::Text(title.to_owned()),
                SqlValue::Text(location.to_owned()),
                SqlValue::Text(notes.to_owned()),
            ],
        )?;
    }
    Ok(())
}

fn insert_calendar_items_and_fts<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    items: &[DocumentCalendarItem],
) -> Result<(), RepoError> {
    if items.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = items
        .iter()
        .map(|item| {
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
        })
        .collect();
    let _ = tx.exec_many(
        r#"INSERT INTO "document_calendar_items"
             (local_id, item_key, category, title, all_day, start_date, start_time,
              end_date, end_time, time_zone, location, notes, repeat, repeat_interval,
              repeat_until, exdates, row_id)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"#,
        &batch,
    )?;
    let inserted = exec_sql(
        tx,
        r#"SELECT calendar_item_rowid, title, location, notes
           FROM "document_calendar_items" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    let fts_batch: Vec<Vec<SqlValue>> = inserted
        .rows
        .iter()
        .map(|row| {
            Ok(vec![
                SqlValue::Integer(req_i64(
                    row,
                    "document_calendar_items",
                    "calendar_item_rowid",
                )?),
                SqlValue::Text(req_text(row, "document_calendar_items", "title")?),
                SqlValue::Text(req_text(row, "document_calendar_items", "location")?),
                SqlValue::Text(req_text(row, "document_calendar_items", "notes")?),
            ])
        })
        .collect::<Result<Vec<_>, RepoError>>()?;
    for table in [
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        let _ = tx.exec_many(
            &format!(
                r#"INSERT INTO "{table}" (rowid, title, location, notes)
                   VALUES (?1, ?2, ?3, ?4)"#
            ),
            &fts_batch,
        )?;
    }
    Ok(())
}

fn clear_calendar_items_and_fts<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    let old_items = exec_sql(
        tx,
        r#"SELECT calendar_item_rowid, title, location, notes
           FROM "document_calendar_items" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    for row in &old_items.rows {
        let rowid = req_i64(row, "document_calendar_items", "calendar_item_rowid")?;
        let title = req_text(row, "document_calendar_items", "title")?;
        let location = req_text(row, "document_calendar_items", "location")?;
        let notes = req_text(row, "document_calendar_items", "notes")?;
        delete_calendar_item_fts(tx, rowid, &title, &location, &notes)?;
    }
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "document_calendar_items" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    Ok(())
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
        clear_calendar_items_and_fts(tx, local_id)?;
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
    run_in_savepoint(storage, "replace_doc_calendar", |tx| {
        clear_calendar_items_and_fts(tx, &index.local_id)?;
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
        insert_calendar_items_and_fts(tx, &index.local_id, items)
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
