//! Placements that a listing says are gone (`container_document_tombstone_holds`).
//!
//! A listing is unsigned, so its tombstone hides a document in one folder until
//! a verified head decides. The link row stays meanwhile. Every query that shows
//! what is in a folder leaves out the hidden links, and does it with
//! [`shown_links_sql`] or [`list_shown_document_container_links`]. Every one that
//! stores which folder shows a document first does it with [`first_folder_sql`].

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::intents::PLACEMENT_RECONCILED_HOLD_KIND;
use super::row_reader::RowReader;
use super::{RepoError, exec_sql, req_text};

/// Base retry delay (`15 min`) for held container-document tombstones.
pub const HELD_TOMBSTONE_RETRY_INTERVAL_MS: i64 = 15 * 60 * 1000;
/// Maximum exponential backoff doublings (`2^7 * 15 min = 32 h`).
pub const HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS: u32 = 7;

const TABLE: &str = "container_document_tombstone_holds";
const COLUMNS: &str = "document_id, container_id, tombstoned_at, attempts, hidden, updated_at";

/// Computes exponential retry delay in milliseconds for `attempts` (capped at 32h).
#[must_use]
pub fn held_tombstone_retry_delay_ms(attempts: i64) -> i64 {
    let shift = u32::try_from(attempts.saturating_sub(1).max(0))
        .unwrap_or(HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS)
        .min(HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS);
    HELD_TOMBSTONE_RETRY_INTERVAL_MS.saturating_mul(1_i64 << shift)
}

/// Persisted hold row in `container_document_tombstone_holds`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDocumentTombstoneHold {
    /// Document id.
    pub document_id: String,
    /// Container id.
    pub container_id: String,
    /// ISO-8601 server tombstone timestamp. Empty for a claim: see [`Self::is_claim`].
    pub tombstoned_at: String,
    /// Reads of the head that did not confirm the removal, since the tombstone.
    pub attempts: i64,
    /// Whether the document is currently hidden in this container (`false` once refuted).
    pub hidden: bool,
    /// ISO-8601 local time of the tombstone or of the last read.
    pub updated_at: String,
}

impl ContainerDocumentTombstoneHold {
    /// Whether there is no tombstone and no link, but a listing that names the
    /// document in this container.
    #[must_use]
    pub const fn is_claim(&self) -> bool {
        self.tombstoned_at.is_empty()
    }

    /// Whether the document is not shown in this container, if it is linked to it.
    #[must_use]
    pub const fn hides_link(&self) -> bool {
        self.hidden && !self.is_claim()
    }
}

fn parse_hold_row(row: &SqlRow) -> Result<ContainerDocumentTombstoneHold, RepoError> {
    let mut r = RowReader::new(row, TABLE);
    let hold = ContainerDocumentTombstoneHold {
        document_id: r.req_text("document_id"),
        container_id: r.req_text("container_id"),
        tombstoned_at: r.req_text("tombstoned_at"),
        attempts: r.req_i64("attempts"),
        hidden: r.req_bool("hidden"),
        updated_at: r.req_text("updated_at"),
    };
    r.finish(hold)
}

/// The link rows that are not hidden, as a table expression with the columns
/// `document_id` and `container_id`. A claim hides none.
#[must_use]
pub fn shown_links_sql() -> &'static str {
    r#"(SELECT link.document_id, link.container_id
  FROM "document_container_projection" link
  WHERE NOT EXISTS (
    SELECT 1 FROM "container_document_tombstone_holds" held
    WHERE held.document_id = link.document_id
      AND held.container_id = link.container_id
      AND held.hidden = 1 AND held.tombstoned_at <> ''))"#
}

/// The folder to store as the first one that shows `document`, as an expression:
/// `wanted`, or if the document is hidden there, one that shows it, or `NULL`.
///
/// Whoever wants a folder may go by a head from before the tombstone, or fail before
/// that is decided. Both names are SQL expressions as well.
pub(super) fn first_folder_sql(document: &str, wanted: &str) -> String {
    format!(
        r#"CASE WHEN EXISTS (
    SELECT 1 FROM "{TABLE}" held
    WHERE held.document_id = {document} AND held.container_id = {wanted}
      AND held.hidden = 1 AND held.tombstoned_at <> '')
  THEN (SELECT MIN(shown.container_id) FROM {} shown WHERE shown.document_id = {document})
  ELSE {wanted} END"#,
        shown_links_sql()
    )
}

/// Lists the containers that show `document_id`, in ascending order.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_shown_document_container_links<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            "SELECT shown.container_id FROM {} shown
             WHERE shown.document_id = ?1 ORDER BY shown.container_id",
            shown_links_sql()
        ),
        vec![SqlValue::Text(document_id.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "document_container_projection", "container_id"))
        .collect()
}

fn list_holds<S: StoragePort + ?Sized>(
    storage: &mut S,
    condition: &str,
    bindings: Vec<SqlValue>,
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {COLUMNS} FROM "{TABLE}" WHERE {condition}
               ORDER BY attempts, document_id, container_id"#
        ),
        bindings,
    )?;
    res.rows.iter().map(parse_hold_row).collect()
}

/// Lists the holds of one document.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_tombstone_holds_of_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    list_holds(
        storage,
        "document_id = ?1",
        vec![SqlValue::Text(document_id.to_owned())],
    )
}

/// Lists the holds with fewer than `max_attempts` attempts, those with the
/// fewest first.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_tombstone_holds_below<S: StoragePort + ?Sized>(
    storage: &mut S,
    max_attempts: i64,
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    list_holds(
        storage,
        "attempts < ?1",
        vec![SqlValue::Integer(max_attempts)],
    )
}

/// Stores `hold` in place of the one for the same placement.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_tombstone_hold<S: StoragePort + ?Sized>(
    storage: &mut S,
    hold: &ContainerDocumentTombstoneHold,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        &format!(
            r#"INSERT OR REPLACE INTO "{TABLE}" ({COLUMNS})
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#
        ),
        vec![
            SqlValue::Text(hold.document_id.clone()),
            SqlValue::Text(hold.container_id.clone()),
            SqlValue::Text(hold.tombstoned_at.clone()),
            SqlValue::Integer(hold.attempts),
            SqlValue::Integer(i64::from(hold.hidden)),
            SqlValue::Text(hold.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Deletes the hold of one placement, if there is one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_tombstone_hold<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    container_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        &format!(r#"DELETE FROM "{TABLE}" WHERE document_id = ?1 AND container_id = ?2"#),
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    )?;
    Ok(())
}

/// Deletes every hold of `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_tombstone_holds_of_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        &format!(r#"DELETE FROM "{TABLE}" WHERE document_id = ?1"#),
        vec![SqlValue::Text(document_id.to_owned())],
    )?;
    Ok(())
}

/// Deletes the holds of placements that are gone, for example because the
/// document was purged or its folder removed. A claim has no link to go with, so it
/// goes with the document or the folder itself. So does a tombstone while a move of this
/// device took the link: a move that is refused or taken back brings it back. And so does
/// one that hides nothing while something else waits for its answer: a head on the way may
/// still name the folder, and a first read shows the document.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn prune_unlinked_tombstone_holds<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"DELETE FROM "{TABLE}" WHERE NOT EXISTS (
                 SELECT 1 FROM "document_container_projection" link
                 WHERE link.document_id = {TABLE}.document_id
                   AND link.container_id = {TABLE}.container_id)
               AND NOT (EXISTS (
                   SELECT 1 FROM "documents" doc
                   WHERE doc.document_id = {TABLE}.document_id
                     AND ({TABLE}.tombstoned_at = '' OR ({TABLE}.hidden = 0
                         AND ({TABLE}.attempts = 0 OR doc.snapshot_end_version = ''))
                       OR EXISTS (
                         SELECT 1 FROM "local_intents" move
                         WHERE move.lane = 'document.placement'
                           AND move.subject_id = {TABLE}.document_id
                           AND COALESCE(move.hold_kind, '') <> '{PLACEMENT_RECONCILED_HOLD_KIND}')))
                 AND EXISTS (SELECT 1 FROM "containers" folder
                             WHERE folder.id = {TABLE}.container_id))"#
        ),
        Vec::new(),
    )?;
    Ok(res.rows_affected)
}
