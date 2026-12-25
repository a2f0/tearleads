//! Selects the next note that is on this device only and can be created on the server.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::waiting_moves::container_takes_nothing_yet;
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;

use crate::sync_failed_tries::FailedTries;
use crate::sync_intent_lanes::ReplayWorkItem;
use crate::sync_refused_moves::RefusedBefore;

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

/// How many notes are read at first. One of them can nearly always go out.
const FIRST_NOTES: usize = 256;

#[derive(Clone)]
struct NewNote {
    updated_at: String,
    local_id: String,
    container_id: String,
}

/// The oldest new notes, or all that come after `after`.
fn list_new_notes<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    after: Option<&NewNote>,
) -> Result<Vec<NewNote>, SyncError> {
    let (updated_at, local_id, limit) = after.map_or(
        ("", "", i64::try_from(FIRST_NOTES).unwrap_or(i64::MAX)),
        |note| (note.updated_at.as_str(), note.local_id.as_str(), -1),
    );
    let res = storage.exec(&SqlQuery {
        sql: concat!(
            r#"SELECT d.updated_at, d.local_id, COALESCE(NULLIF(p.container_id, ''), ("#,
            r#"SELECT l.container_id FROM "document_container_projection" l "#,
            r#"WHERE l.document_id = d.local_id ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1"#,
            r#"), '') AS container_id FROM "documents" d "#,
            r#"LEFT JOIN "document_projection" p ON p.local_id = d.local_id "#,
            r#"WHERE d.app_kind = ?1 AND d.document_id IS NULL "#,
            r#"AND (d.updated_at, d.local_id) > (?2, ?3) "#,
            r#"AND d.sync_failure_code IS NULL AND d.sync_failure_message IS NULL "#,
            r#"AND (EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id AND u.update_id IS NOT NULL) "#,
            r#"OR NOT EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id)) "#,
            r#"AND NOT EXISTS (SELECT 1 FROM "document_typed_places" t WHERE t.app_kind = d.app_kind "#,
            r#"AND t.local_id = d.local_id AND t.held_path IS NOT NULL) "#,
            r#"ORDER BY d.updated_at ASC, d.local_id ASC LIMIT ?4"#,
        )
        .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(updated_at.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Integer(limit),
        ],
    })?;
    let mut notes = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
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
    Ok(notes)
}

fn takes_new_notes<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    folder: &str,
) -> Result<bool, SyncError> {
    let Some(ctr) = get_container(storage, folder)? else {
        return Ok(false);
    };
    Ok(ctr.server_created_at.is_some()
        && !engine.is_organization_sync_blocked(&ctr.organization_id)
        && !container_takes_nothing_yet(storage, folder)?)
}

/// Returns the oldest note that has not failed yet, and keeps one that has in `later`.
pub(crate) fn select_local_document_create<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    failed_tries: &FailedTries,
    later: &mut RefusedBefore,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let app_kind = &engine.config().app_kind;
    let mut takes_notes = StringMap::<bool>::new();
    let mut failed_first: Option<(u64, NewNote)> = None;
    let mut last = None;
    loop {
        let notes = list_new_notes(storage, app_kind, last.as_ref())?;
        let is_all = last.is_some() || notes.len() < FIRST_NOTES;
        last = notes.last().cloned();
        for note in notes {
            let folder = &note.container_id;
            if !takes_notes.contains_key(folder) {
                let takes = takes_new_notes(engine, storage, folder)?;
                let _ = takes_notes.insert(folder.clone(), takes);
            }
            if takes_notes.get(folder) != Some(&true) {
                continue;
            }
            let Some(failed) = failed_tries.of_new_note(&note.local_id) else {
                return create(storage, app_kind, note).map(Some);
            };
            let failed_at_ms = failed.failed_at_ms;
            if failed_first
                .as_ref()
                .is_none_or(|(first_ms, _)| failed_at_ms < *first_ms)
            {
                failed_first = Some((failed_at_ms, note));
            }
        }
        if is_all {
            break;
        }
    }
    if let Some((failed_at_ms, note)) = failed_first
        && later.is_next_failed(failed_at_ms)
    {
        later.failed_first = Some((failed_at_ms, create(storage, app_kind, note)?));
    }
    Ok(None)
}

#[cfg(test)]
#[path = "tests_many_new_notes.rs"]
mod tests;
