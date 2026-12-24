//! Selects the next note that is on this device only and can be created on the server.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::waiting_moves::container_takes_nothing_yet;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;

use crate::sync_failed_tries::FailedTries;
use crate::sync_intent_lanes::ReplayWorkItem;
use crate::sync_refused_moves::RefusedBefore;

fn create<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: String,
    container_id: String,
) -> Result<ReplayWorkItem, SyncError> {
    let frozen_seed = tearleads_engine::sync::document_push::snapshot_initial_seed_for_local_doc(
        storage, app_kind, &local_id,
    )?;
    Ok(ReplayWorkItem::CreateLocalDocument {
        local_id,
        container_id,
        frozen_seed,
    })
}

/// Returns the oldest note that has not failed yet, and keeps one that has in `later`.
pub(crate) fn select_local_document_create<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    failed_tries: &FailedTries,
    later: &mut RefusedBefore,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let app_kind = &engine.config().app_kind;
    let res = storage.exec(&SqlQuery {
        sql: concat!(
            r#"SELECT d.local_id, COALESCE(NULLIF(p.container_id, ''), ("#,
            r#"SELECT l.container_id FROM "document_container_projection" l "#,
            r#"WHERE l.document_id = d.local_id ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1"#,
            r#")) AS container_id FROM "documents" d "#,
            r#"LEFT JOIN "document_projection" p ON p.local_id = d.local_id "#,
            r#"WHERE d.app_kind = ?1 AND d.document_id IS NULL "#,
            r#"AND d.sync_failure_code IS NULL AND d.sync_failure_message IS NULL "#,
            r#"AND (EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id AND u.update_id IS NOT NULL) "#,
            r#"OR NOT EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id)) "#,
            r#"AND NOT EXISTS (SELECT 1 FROM "document_typed_places" t WHERE t.app_kind = d.app_kind "#,
            r#"AND t.local_id = d.local_id AND t.held_path IS NOT NULL) "#,
            r#"ORDER BY d.updated_at ASC, d.local_id ASC LIMIT 256"#,
        )
        .to_owned(),
        bindings: vec![SqlValue::Text(app_kind.clone())],
    })?;
    let mut failed_first: Option<(u64, &String, &String)> = None;
    for row in &res.rows {
        let Some(SqlValue::Text(local_id)) = row.columns.get("local_id") else {
            continue;
        };
        let Some(SqlValue::Text(container_id)) = row.columns.get("container_id") else {
            continue;
        };
        if container_id.is_empty() {
            continue;
        }
        let Some(ctr) = get_container(storage, container_id)? else {
            continue;
        };
        if ctr.server_created_at.is_none()
            || engine.is_organization_sync_blocked(&ctr.organization_id)
            || container_takes_nothing_yet(storage, container_id)?
        {
            continue;
        }
        let Some(failed) = failed_tries.of_new_note(local_id) else {
            return create(storage, app_kind, local_id.clone(), container_id.clone()).map(Some);
        };
        if failed_first.is_none_or(|(first_ms, ..)| failed.failed_at_ms < first_ms) {
            failed_first = Some((failed.failed_at_ms, local_id, container_id));
        }
    }
    if let Some((failed_at_ms, local_id, container_id)) = failed_first
        && later.is_next_failed(failed_at_ms)
    {
        let work = create(storage, app_kind, local_id.clone(), container_id.clone())?;
        later.failed_first = Some((failed_at_ms, work));
    }
    Ok(None)
}
