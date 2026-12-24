//! What has to leave a folder on the server before that folder is moved on.

use super::intents::CANCELLED_HOLD_KIND;
use super::tombstone_holds::shown_links_sql;
use super::{RepoError, exec_sql, opt_text, req_bool, req_i64, req_text};
use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

/// What this device has taken out of a folder, while the server still has it in there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Leaver {
    /// A folder, with its ID.
    Folder(String),
    /// Notes whose moves wait for the same folders, namely those that they are put into. The
    /// list is empty if they only leave some, or are taken back to where they were.
    Notes(Vec<String>),
}

/// Moves that take the same thing, or notes to the same folders, out of `folder`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Leaving {
    /// The folder that is left.
    pub folder: String,
    /// What leaves it.
    pub leaver: Leaver,
    /// The ID of one of these moves.
    pub intent_id: String,
    /// How many moves there are.
    pub count: u64,
}

/// What a waiting move moves, for the user to recognize.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MovedItem {
    /// The name on this device, if there is one.
    pub name: Option<String>,
    /// Whether it is a folder, and not a note.
    pub is_folder: bool,
}

/// What the move `intent_id` moves, if it still waits.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn moved_item<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent_id: &str,
) -> Result<Option<MovedItem>, RepoError> {
    let sql = r#"SELECT i.lane = 'container.move' AS is_folder,
                        NULLIF(COALESCE(c.display_name, p.title), '') AS name
                 FROM "local_intents" i
                 LEFT JOIN "containers" c ON i.lane = 'container.move' AND c.id = i.subject_id
                 LEFT JOIN "document_projection" p ON i.lane = 'document.placement'
                   AND (p.local_id = i.local_id OR p.document_id = i.subject_id)
                 WHERE i.id = ?1 LIMIT 1"#;
    let found = exec_sql(storage, sql, vec![SqlValue::Text(intent_id.to_owned())])?;
    let row = found.rows.first();
    row.map(|row| {
        Ok(MovedItem {
            name: opt_text(row, "local_intents", "name")?,
            is_folder: req_bool(row, "local_intents", "is_folder")?,
        })
    })
    .transpose()
}

/// The folder and every one that it lies in on this device.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn folder_and_above<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<StringSet, RepoError> {
    let sql = r#"WITH RECURSIVE above(id) AS (
                   SELECT ?1
                   UNION
                   SELECT c.parent_id FROM "containers" c JOIN above a ON c.id = a.id
                 )
                 SELECT id FROM above WHERE id IS NOT NULL"#;
    let found = exec_sql(storage, sql, vec![SqlValue::Text(container_id.to_owned())])?;
    let rows = found.rows.iter();
    rows.map(|row| req_text(row, "containers", "id")).collect()
}

/// Folders with a move that is not settled, each with something that has to leave it: the
/// server still has that in it, or below it, and this device does not.
///
/// What leaves inside another folder that is moved is not named. It is gone from the outer
/// folder as soon as the other one is. What was taken back may have gone through before, so
/// that the folders which it was asked for count as well.
///
/// A row under the local ID of a note counts for nothing: saving writes it, and a move of a
/// note that the server has leaves it behind. Nor does a folder in which a listing hides the
/// note: the user moves a folder by what it shows, so the note has left it for them.
///
/// Notes are left out if only the user can end what they wait for: the server refused them
/// for good, or their new place is one that the user has to confirm.
///
/// Every step of the lane asks this while a folder move waits. So each note is looked up by
/// an index, and `notes` is read once: otherwise 4,000 notes take seconds.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn folders_with_leavers<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
) -> Result<Vec<Leaving>, RepoError> {
    let shown = shown_links_sql();
    let sql = format!(
        r#"WITH RECURSIVE moves AS (
             SELECT id AS intent, subject_id AS id, NULLIF(source_container_id, '') AS source,
                    CASE WHEN hold_kind = '{CANCELLED_HOLD_KIND}'
                         THEN target_container_id END AS cancelled
             FROM "local_intents" WHERE lane = 'container.move' AND sync_status <> 'synced'
           ), notes AS MATERIALIZED (
             SELECT i.id AS intent, i.subject_id AS id, i.local_id,
                    COALESCE(i.hold_kind, '') = '{CANCELLED_HOLD_KIND}' AS is_cancelled,
                    i.source_container_id AS source, i.target_container_id AS target,
                    EXISTS (SELECT 1 FROM "document_intent_link_targets" l
                            WHERE l.intent_id = i.id) AS has_list
             FROM "local_intents" i
             WHERE i.lane = 'document.placement'
               AND (i.sync_status = 'pending'
                    OR (i.sync_status = 'blocked' AND i.failure_code IS NULL))
               AND (COALESCE(i.hold_kind, '') = '{CANCELLED_HOLD_KIND}' OR NOT EXISTS (
                 SELECT 1 FROM "document_typed_places" t
                 WHERE t.app_kind = ?1 AND t.held_path IS NOT NULL
                   AND t.local_id = COALESCE(NULLIF(i.local_id, ''), (
                     SELECT d.local_id FROM "documents" d
                     WHERE d.app_kind = ?1 AND d.document_id = i.subject_id))))
           ), parents(id, parent) AS (
             SELECT c.id, COALESCE(m.source, c.parent_id)
             FROM "containers" c LEFT JOIN moves m ON m.id = c.id
             UNION ALL
             SELECT id, cancelled FROM moves WHERE cancelled IS NOT NULL
           ), here(leaver, id) AS (
             SELECT intent, id FROM moves
             UNION
             SELECT n.intent, p.container_id FROM notes n
             JOIN {shown} p ON p.document_id = n.id
             UNION
             SELECT n.intent, p.container_id FROM notes n
             JOIN "document_projection" p ON p.local_id = n.local_id
             UNION
             SELECT h.leaver, c.parent_id FROM here h JOIN "containers" c ON c.id = h.id
           ), there(leaver, id) AS (
             SELECT m.intent, p.parent FROM moves m JOIN parents p ON p.id = m.id
             UNION
             SELECT n.intent, l.container_id FROM notes n
             JOIN "document_intent_link_targets" l ON l.intent_id = n.intent
             WHERE l.operation IN ('unlink', 'undo')
             UNION
             SELECT intent, CASE WHEN is_cancelled THEN target ELSE source END FROM notes
             WHERE NOT has_list
             UNION
             SELECT t.leaver, p.parent FROM there t JOIN parents p ON p.id = t.id
             LEFT JOIN here h ON h.leaver = t.leaver AND h.id = t.id
             WHERE h.id IS NULL OR t.id NOT IN (SELECT id FROM moves)
           ), wanted(intent, id) AS (
             SELECT n.intent, l.container_id FROM notes n
             JOIN "document_intent_link_targets" l ON l.intent_id = n.intent
             WHERE l.operation IN ('link', 'keep') AND NOT n.is_cancelled
             UNION
             SELECT intent, target FROM notes WHERE NOT has_list AND NOT is_cancelled
           )
           SELECT left_folder, folder, targets, MIN(leaver) AS intent, COUNT(*) AS count FROM (
             SELECT t.id AS left_folder, m.id AS folder, t.leaver,
                    CASE WHEN m.id IS NULL THEN (
                      SELECT group_concat(id, char(10)) FROM (
                        SELECT w.id FROM wanted w WHERE w.intent = t.leaver ORDER BY w.id)
                    ) END AS targets
             FROM there t
             LEFT JOIN here h ON h.leaver = t.leaver AND h.id = t.id
             LEFT JOIN moves m ON m.intent = t.leaver
             WHERE h.id IS NULL AND t.id IN (SELECT id FROM moves))
           GROUP BY left_folder, folder, targets"#
    );
    let found = exec_sql(storage, &sql, vec![SqlValue::Text(app_kind.to_owned())])?;
    let rows = found.rows.iter();
    rows.map(|row| {
        let leaver = if let Some(folder) = opt_text(row, "local_intents", "folder")? {
            Leaver::Folder(folder)
        } else {
            let targets = opt_text(row, "local_intents", "targets")?.unwrap_or_default();
            Leaver::Notes(targets.lines().map(str::to_owned).collect())
        };
        Ok(Leaving {
            folder: req_text(row, "local_intents", "left_folder")?,
            leaver,
            intent_id: req_text(row, "local_intents", "intent")?,
            count: u64::try_from(req_i64(row, "local_intents", "count")?).unwrap_or(1),
        })
    })
    .collect()
}
