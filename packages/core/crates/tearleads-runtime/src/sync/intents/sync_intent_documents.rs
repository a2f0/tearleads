//! Selects the next note that is on this device only and can be created on the server.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::waiting_moves::container_takes_nothing_yet;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;

use crate::sync::intents::sync_failed_tries::FailedTries;
use crate::sync::intents::sync_intent_lanes::ReplayWorkItem;
use crate::sync::intents::sync_refused_moves::RefusedBefore;

fn create<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    note: NewNote,
) -> Result<ReplayWorkItem, SyncError> {
    let frozen_seed = tearleads_engine::sync::document_push::snapshot_initial_seed_for_local_doc(
        storage,
        app_kind,
        &note.local_id,
    )?;
    Ok(ReplayWorkItem::CreateLocalDocument {
        local_id: note.local_id,
        container_id: note.container_id,
        frozen_seed,
    })
}

/// How many notes each bounded unfailed page reads, and the target batch size
/// when checking failed notes (extended to keep equal `failed_at_ms` ties together).
const NOTE_PAGE_SIZE: usize = 64;

#[derive(Clone)]
struct NewNote {
    updated_at: String,
    local_id: String,
    container_id: String,
}

const NEW_NOTE_SELECT_JOIN: &str = concat!(
    r#"SELECT d.updated_at, d.local_id, c.id AS container_id FROM "documents" d "#,
    r#"LEFT JOIN "document_projection" p ON p.local_id = d.local_id "#,
    r#"CROSS JOIN "containers" c ON c.id = COALESCE(NULLIF(p.container_id, ''), ("#,
    r#"SELECT l.container_id FROM "document_container_projection" l "#,
    r#"WHERE l.document_id = d.local_id ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1"#,
    r#"), '') "#,
    r#"WHERE d.app_kind = ?1 AND d.document_id IS NULL "#,
    r#"AND d.sync_failure_code IS NULL AND d.sync_failure_message IS NULL "#,
    r#"AND c.server_created_at IS NOT NULL "#,
);

const NEW_NOTE_ELIGIBLE_FILTERS: &str = concat!(
    r#"AND (?2 IS NULL OR c.organization_id NOT IN (SELECT value FROM json_each(?2))) "#,
    r#"AND (?3 IS NULL OR c.id NOT IN (SELECT value FROM json_each(?3))) "#,
    r#"AND (EXISTS (SELECT 1 FROM "document_history_updates" u "#,
    r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id AND u.update_id IS NOT NULL) "#,
    r#"OR NOT EXISTS (SELECT 1 FROM "document_history_updates" u "#,
    r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id)) "#,
    r#"AND NOT EXISTS (SELECT 1 FROM "document_typed_places" t WHERE t.app_kind = d.app_kind "#,
    r#"AND t.local_id = d.local_id AND t.held_path IS NOT NULL) "#,
);

fn opt_json_array(values: &[&str]) -> SqlValue {
    if values.is_empty() {
        SqlValue::Null
    } else {
        serde_json::to_string(values).map_or(SqlValue::Null, SqlValue::Text)
    }
}

fn opt_json_set(values: &StringSet) -> SqlValue {
    let refs: Vec<&str> = values.iter().map(String::as_str).collect();
    opt_json_array(&refs)
}

fn decode_notes(rows: &[tearleads_client::ports::SqlRow]) -> Vec<NewNote> {
    let mut notes = Vec::with_capacity(rows.len());
    for row in rows {
        let text = |name| match row.columns.get(name) {
            Some(SqlValue::Text(value)) => value.clone(),
            _ => String::new(),
        };
        notes.push(NewNote {
            updated_at: text("updated_at"),
            local_id: text("local_id"),
            container_id: text("container_id"),
        });
    }
    notes
}

struct NewNoteFilters<'a> {
    app_kind: &'a str,
    paused_orgs: SqlValue,
    excluded_folders: Vec<String>,
    takes_notes: StringMap<bool>,
}

impl<'a> NewNoteFilters<'a> {
    fn new(app_kind: &'a str, paused_orgs: &StringSet) -> Self {
        Self {
            app_kind,
            paused_orgs: opt_json_set(paused_orgs),
            excluded_folders: Vec::new(),
            takes_notes: StringMap::new(),
        }
    }

    fn excluded_folders_param(&self) -> SqlValue {
        let refs: Vec<&str> = self.excluded_folders.iter().map(String::as_str).collect();
        opt_json_array(&refs)
    }

    fn folder_takes_notes<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        folder: &str,
    ) -> Result<bool, SyncError> {
        if let Some(&takes) = self.takes_notes.get(folder) {
            return Ok(takes);
        }
        let takes = !container_takes_nothing_yet(storage, folder)?;
        let _ = self.takes_notes.insert(folder.to_owned(), takes);
        if !takes {
            self.excluded_folders.push(folder.to_owned());
        }
        Ok(takes)
    }
}

fn unfailed_notes_sql(has_cursor: bool) -> String {
    let cursor = if has_cursor {
        "AND (d.updated_at, d.local_id) > (?4, ?5) "
    } else {
        ""
    };
    format!(
        "{NEW_NOTE_SELECT_JOIN}\
         {cursor}\
         AND (?6 IS NULL OR d.local_id NOT IN (SELECT value FROM json_each(?6))) \
         {NEW_NOTE_ELIGIBLE_FILTERS}\
         ORDER BY d.updated_at ASC, d.local_id ASC LIMIT ?7"
    )
}

/// One bounded page of unfailed new notes after `after`, ordered by `documents_local_create_order_idx`.
fn list_unfailed_new_notes<S: StoragePort + ?Sized>(
    storage: &mut S,
    filters: &NewNoteFilters<'_>,
    after: Option<&NewNote>,
    failed_ids: &SqlValue,
) -> Result<Vec<NewNote>, SyncError> {
    let (after_updated_at, after_local_id) = match after {
        Some(note) => (
            SqlValue::Text(note.updated_at.clone()),
            SqlValue::Text(note.local_id.clone()),
        ),
        None => (SqlValue::Null, SqlValue::Null),
    };
    let res = storage.exec(&SqlQuery {
        sql: unfailed_notes_sql(after.is_some()),
        bindings: vec![
            SqlValue::Text(filters.app_kind.to_owned()),
            filters.paused_orgs.clone(),
            filters.excluded_folders_param(),
            after_updated_at,
            after_local_id,
            failed_ids.clone(),
            SqlValue::Integer(i64::try_from(NOTE_PAGE_SIZE).unwrap_or(i64::MAX)),
        ],
    })?;
    Ok(decode_notes(&res.rows))
}

/// Checks one bounded batch of previously failed `local_id`s and returns the eligible ones
/// in `(updated_at ASC, local_id ASC)` order so equal `failed_at_ms` ties keep the oldest note.
fn list_failed_batch<S: StoragePort + ?Sized>(
    storage: &mut S,
    filters: &NewNoteFilters<'_>,
    local_ids: &[&str],
) -> Result<Vec<NewNote>, SyncError> {
    let res = storage.exec(&SqlQuery {
        sql: format!(
            "{NEW_NOTE_SELECT_JOIN}\
             AND d.local_id IN (SELECT value FROM json_each(?4)) \
             {NEW_NOTE_ELIGIBLE_FILTERS}\
             ORDER BY d.updated_at ASC, d.local_id ASC"
        ),
        bindings: vec![
            SqlValue::Text(filters.app_kind.to_owned()),
            filters.paused_orgs.clone(),
            filters.excluded_folders_param(),
            opt_json_array(local_ids),
        ],
    })?;
    Ok(decode_notes(&res.rows))
}

/// Finds the earliest-failed eligible new note without scanning every local note.
fn select_earliest_failed_new_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    filters: &mut NewNoteFilters<'_>,
    failed_tries: &FailedTries,
    later: &RefusedBefore,
) -> Result<Option<(u64, NewNote)>, SyncError> {
    let mut candidates: Vec<(u64, &str)> = failed_tries
        .failed_new_notes()
        .filter_map(|(local_id, failed_at_ms)| {
            later
                .is_next_failed(failed_at_ms)
                .then_some((failed_at_ms, local_id))
        })
        .collect();
    if candidates.is_empty() {
        return Ok(None);
    }
    tearleads_core::canonical::sort_stable(&mut candidates);
    let mut start = 0;
    while start < candidates.len() {
        let mut end = (start + NOTE_PAGE_SIZE).min(candidates.len());
        // Keep ties on `failed_at_ms` in the same batch so the oldest `(updated_at, local_id)` wins.
        if let Some(&(boundary_ms, _)) = candidates.get(end.saturating_sub(1)) {
            while candidates
                .get(end)
                .is_some_and(|&(ms, _)| ms == boundary_ms)
            {
                end += 1;
            }
        }
        let Some(chunk) = candidates.get(start..end) else {
            break;
        };
        let ids: Vec<&str> = chunk.iter().map(|&(_, id)| id).collect();
        let notes = list_failed_batch(storage, filters, &ids)?;
        let mut best: Option<(u64, NewNote)> = None;
        for note in notes {
            if !filters.folder_takes_notes(storage, &note.container_id)? {
                continue;
            }
            if let Some(failed) = failed_tries.of_new_note(&note.local_id)
                && best
                    .as_ref()
                    .is_none_or(|(best_ms, _)| failed.failed_at_ms < *best_ms)
            {
                best = Some((failed.failed_at_ms, note));
            }
        }
        if best.is_some() {
            return Ok(best);
        }
        start = end;
    }
    Ok(None)
}

/// Returns the oldest note that has not failed yet, and keeps one that has in `later`.
pub(crate) fn select_local_document_create<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    failed_tries: &FailedTries,
    later: &mut RefusedBefore,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    if !matches!(engine.pause_read_state(), OrganizationSyncPauseRead::Read) {
        return Ok(None);
    }
    let app_kind = &engine.config().app_kind;
    let paused_orgs = engine.paused_organization_ids();
    let mut filters = NewNoteFilters::new(app_kind, &paused_orgs);
    let failed_ids_vec: Vec<&str> = failed_tries
        .failed_new_notes()
        .map(|(local_id, _)| local_id)
        .collect();
    let failed_ids = opt_json_array(&failed_ids_vec);

    let mut last: Option<NewNote> = None;
    loop {
        let notes = list_unfailed_new_notes(storage, &filters, last.as_ref(), &failed_ids)?;
        let exhausted = notes.len() < NOTE_PAGE_SIZE;
        last = notes.last().cloned();
        for note in notes {
            if filters.folder_takes_notes(storage, &note.container_id)? {
                return create(storage, app_kind, note).map(Some);
            }
        }
        if exhausted {
            break;
        }
    }
    if let Some((failed_at_ms, note)) =
        select_earliest_failed_new_note(storage, &mut filters, failed_tries, later)?
        && later.is_next_failed(failed_at_ms)
    {
        later.failed_first = Some((failed_at_ms, create(storage, app_kind, note)?));
    }
    Ok(None)
}

#[cfg(test)]
#[path = "tests_many_new_notes.rs"]
mod tests;
