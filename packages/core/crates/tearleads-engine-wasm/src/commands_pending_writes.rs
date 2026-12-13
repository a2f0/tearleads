//! Pending local writes inspection (`listPendingWrites`), orphaned document
//! counting, and sync notice dismissal (`dismissLocalSyncNotice`).

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::intents::{
    LocalIntentHold, delete_local_sync_notice, list_all_local_intents,
};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::commands::{opt_limit, req_str};
use crate::commands_queries::{sql_str, sql_u64};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

fn count_sql_rows<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    sql: &str,
) -> Result<usize, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(res
        .rows
        .first()
        .map_or(0, |r| usize::try_from(sql_u64(r, "cnt")).unwrap_or(0)))
}

/// Counts orphaned local documents (no container assignment and no linked
/// `document_container_projection` row, excluding system profile kinds).
#[inline(never)]
pub(crate) fn count_orphaned_documents<H: EngineHostCallbacks>(
    host: &H,
) -> Result<usize, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT COUNT(*) AS cnt
                    FROM "documents" d
                    LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                    WHERE d.app_kind = 'documents'
                      AND (p.document_kind IS NULL OR p.document_kind <> ?1)
                      AND (p.container_id IS NULL OR p.container_id = '')
                      AND NOT EXISTS (
                        SELECT 1 FROM "document_container_projection" l
                        WHERE l.document_id = d.local_id
                           OR (d.document_id IS NOT NULL AND l.document_id = d.document_id)
                      )"#
            .to_owned(),
            bindings: vec![SqlValue::Text(
                ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
            )],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let count = res
        .rows
        .first()
        .map_or(0, |r| usize::try_from(sql_u64(r, "cnt")).unwrap_or(0));
    Ok(count)
}

/// Lists identity-wide pending local writes: queued Loro document updates,
/// pending attachment uploads, local structural intents, orphaned documents,
/// and retained recovery folders.
#[inline(never)]
pub(crate) fn cmd_list_pending_writes<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let limit = opt_limit(params, "limit", 500, 2000)?;
    let lim_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut storage = HostStoragePort::new(host);

    let queued_updates = query_queued_updates(&mut storage, lim_i64)?;
    let queued_updates_total = count_sql_rows(
        &mut storage,
        r#"SELECT COUNT(*) AS cnt FROM (
             SELECT 1 FROM "document_history_updates"
             WHERE update_id IS NOT NULL
             GROUP BY app_kind, local_id
           )"#,
    )?;
    let pending_attachments = query_pending_attachments(&mut storage, lim_i64)?;
    let pending_attachments_total = count_sql_rows(
        &mut storage,
        r#"SELECT COUNT(*) AS cnt FROM "document_pending_attachments""#,
    )?;
    let (local_intents, local_intents_total) = query_local_intents_json(&mut storage, limit)?;
    let orphaned_document_ids = query_orphaned_document_ids(&mut storage, lim_i64)?;
    let orphaned_document_count = count_orphaned_documents(host)?;
    let retained_recovery_folder_ids = query_recovery_folder_ids(&mut storage, lim_i64)?;
    let retained_recovery_folder_count =
        crate::commands_projection::count_recovery_folders(host, None)?;

    let total_count = queued_updates_total
        + pending_attachments_total
        + local_intents_total
        + orphaned_document_count
        + retained_recovery_folder_count;

    Ok(json!({
        "queuedUpdates": queued_updates,
        "pendingAttachments": pending_attachments,
        "localIntents": local_intents,
        "orphanedDocumentCount": orphaned_document_count,
        "orphanedDocumentIds": orphaned_document_ids,
        "retainedRecoveryFolderCount": retained_recovery_folder_count,
        "retainedRecoveryFolderIds": retained_recovery_folder_ids,
        "totalCount": total_count,
    }))
}

#[inline(never)]
fn query_queued_updates<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<Value>, (&'static str, String)> {
    let upd_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT
                      u.app_kind, u.local_id, COUNT(*) AS update_count,
                      MIN(u.created_at) AS oldest_created_at,
                      MAX(u.created_at) AS newest_created_at,
                      d.document_id, d.sync_failure_code, d.sync_failure_message,
                      p.container_id, p.document_kind, p.title
                    FROM "document_history_updates" u
                    LEFT JOIN "documents" d
                      ON d.app_kind = u.app_kind AND d.local_id = u.local_id
                    LEFT JOIN "document_projection" p
                      ON u.app_kind = 'documents' AND p.local_id = u.local_id
                    WHERE u.update_id IS NOT NULL
                    GROUP BY u.app_kind, u.local_id
                    ORDER BY oldest_created_at ASC, u.local_id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Integer(lim_i64)],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(upd_res
        .rows
        .iter()
        .map(|row| {
            json!({
                "appKind": sql_str(row, "app_kind").unwrap_or_default(),
                "localId": sql_str(row, "local_id").unwrap_or_default(),
                "documentId": sql_str(row, "document_id"),
                "containerId": sql_str(row, "container_id"),
                "documentKind": sql_str(row, "document_kind"),
                "title": sql_str(row, "title"),
                "updateCount": sql_u64(row, "update_count"),
                "oldestCreatedAt": sql_str(row, "oldest_created_at"),
                "newestCreatedAt": sql_str(row, "newest_created_at"),
                "syncFailureCode": sql_str(row, "sync_failure_code"),
                "syncFailureMessage": sql_str(row, "sync_failure_message"),
            })
        })
        .collect())
}

#[inline(never)]
fn query_pending_attachments<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<Value>, (&'static str, String)> {
    let att_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT
                      a.local_id, a.slot_id, a.name, a.mime_type, a.byte_length,
                      a.created_at, a.requeued, p.document_id, p.container_id, p.title
                    FROM "document_pending_attachments" a
                    LEFT JOIN "document_projection" p ON p.local_id = a.local_id
                    ORDER BY a.created_at ASC, a.local_id ASC, a.slot_id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Integer(lim_i64)],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(att_res
        .rows
        .iter()
        .map(|row| {
            json!({
                "localId": sql_str(row, "local_id").unwrap_or_default(),
                "slotId": sql_str(row, "slot_id").unwrap_or_default(),
                "name": sql_str(row, "name").unwrap_or_default(),
                "mimeType": sql_str(row, "mime_type"),
                "byteLength": sql_u64(row, "byte_length"),
                "createdAt": sql_str(row, "created_at").unwrap_or_default(),
                "requeued": sql_u64(row, "requeued") != 0,
                "documentId": sql_str(row, "document_id"),
                "containerId": sql_str(row, "container_id"),
                "title": sql_str(row, "title"),
            })
        })
        .collect())
}

#[inline(never)]
fn query_local_intents_json<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    limit: usize,
) -> Result<(Vec<Value>, usize), (&'static str, String)> {
    let total = count_sql_rows(storage, r#"SELECT COUNT(*) AS cnt FROM "local_intents""#)?;
    let intents =
        list_all_local_intents(storage, limit).map_err(|e| ("repo_error", e.to_string()))?;
    let rows = intents
        .into_iter()
        .map(|r| {
            let (hold_kind, hold_since) = match r.hold {
                LocalIntentHold::None => (None, None),
                LocalIntentHold::Held { kind, since } => (Some(kind), Some(since)),
            };
            json!({
                "id": r.id,
                "lane": r.lane.as_str(),
                "intentType": r.intent_type,
                "subjectId": r.subject_id,
                "localId": r.local_id,
                "targetContainerId": r.target_container_id,
                "sourceContainerId": r.source_container_id,
                "syncStatus": r.sync_status.as_str(),
                "holdKind": hold_kind,
                "holdSince": hold_since,
                "failureCode": r.failure_code,
                "lastError": r.last_error,
                "createdAt": r.created_at,
                "updatedAt": r.updated_at,
            })
        })
        .collect();
    Ok((rows, total))
}

#[inline(never)]
fn query_orphaned_document_ids<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<String>, (&'static str, String)> {
    let orphan_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT d.local_id
                    FROM "documents" d
                    LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                    WHERE d.app_kind = 'documents'
                      AND (p.document_kind IS NULL OR p.document_kind <> ?1)
                      AND (p.container_id IS NULL OR p.container_id = '')
                      AND NOT EXISTS (
                        SELECT 1 FROM "document_container_projection" l
                        WHERE l.document_id = d.local_id
                           OR (d.document_id IS NOT NULL AND l.document_id = d.document_id)
                      )
                    ORDER BY d.updated_at DESC, d.local_id ASC
                    LIMIT ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
                SqlValue::Integer(lim_i64),
            ],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(orphan_res
        .rows
        .iter()
        .filter_map(|r| sql_str(r, "local_id"))
        .collect())
}

#[inline(never)]
fn query_recovery_folder_ids<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<String>, (&'static str, String)> {
    let recovery_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT d.container_id
                    FROM "dormant_container_metadata" d
                    WHERE d.container_id <> ''
                      AND NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = d.container_id)
                    ORDER BY d.container_id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Integer(lim_i64)],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(recovery_res
        .rows
        .iter()
        .filter_map(|r| sql_str(r, "container_id"))
        .collect())
}

/// Deletes/dismisses a local sync notice by id.
#[inline(never)]
pub(crate) fn cmd_dismiss_local_sync_notice<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let id = req_str(params, "id")?;
    let mut storage = HostStoragePort::new(host);
    let dismissed =
        delete_local_sync_notice(&mut storage, id).map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({
        "id": id,
        "dismissed": dismissed,
    }))
}
