//! Pending local writes inspection (`listPendingWrites`), orphaned document
//! counting, and sync notice dismissal (`dismissLocalSyncNotice`).

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::intent_ops::list_unsynced_local_intents;
#[cfg(test)]
use tearleads_client::repos::intents::delete_local_sync_notice;
use tearleads_client::repos::intents::{LocalIntentHold, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::repos::waiting_moves::RefusedFolderMoves;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::PendingHeldPlace;

#[cfg(test)]
use crate::commands::{opt_limit, req_str};
use crate::commands_held_places::name_held_places;
use crate::commands_queries::{sql_str, sql_u64};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) struct QueuedUpdateRow {
    pub(crate) app_kind: String,
    pub(crate) local_id: String,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) document_kind: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) update_count: u64,
    pub(crate) oldest_created_at: Option<String>,
    pub(crate) newest_created_at: Option<String>,
    pub(crate) sync_failure_code: Option<String>,
    pub(crate) sync_failure_message: Option<String>,
}

pub(crate) struct PendingAttachmentRow {
    pub(crate) local_id: String,
    pub(crate) slot_id: String,
    pub(crate) name: String,
    pub(crate) mime_type: Option<String>,
    pub(crate) byte_length: u64,
    pub(crate) created_at: String,
    pub(crate) requeued: bool,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) sync_failure_code: Option<String>,
    pub(crate) document_has_sync_failure: bool,
}

pub(crate) struct PendingWritesCoreResult {
    pub(crate) queued_updates: Vec<QueuedUpdateRow>,
    pub(crate) pending_attachments: Vec<PendingAttachmentRow>,
    pub(crate) local_intents: Vec<LocalIntentRecord>,
    pub(crate) orphaned_document_count: usize,
    pub(crate) orphaned_document_ids: Vec<String>,
    pub(crate) retained_recovery_folder_count: usize,
    pub(crate) retained_recovery_folder_ids: Vec<String>,
    pub(crate) total_count: usize,
    pub(crate) held_places: Vec<PendingHeldPlace>,
}

fn count_sql_rows<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    sql: &str,
) -> Result<usize, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res
        .rows
        .first()
        .map_or(0, |r| usize::try_from(sql_u64(r, "cnt")).unwrap_or(0)))
}

const ORPHANED_DOCUMENTS_FROM_WHERE: &str = r#"FROM "documents" d
LEFT JOIN "document_projection" p ON p.local_id = d.local_id
WHERE d.app_kind = 'documents'
  AND (p.document_kind IS NULL OR p.document_kind <> ?1)
  AND (p.container_id IS NULL OR p.container_id = '')
  AND NOT EXISTS (
    SELECT 1 FROM "document_container_projection" l
    WHERE l.document_id = d.local_id
       OR (d.document_id IS NOT NULL AND l.document_id = d.document_id)
  )"#;

/// Counts orphaned local documents (no container assignment and no linked
/// `document_container_projection` row, excluding system profile kinds).
#[inline(never)]
pub(crate) fn count_orphaned_documents<H: EngineHostCallbacks>(
    host: &H,
) -> Result<usize, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let res = storage
        .exec(&SqlQuery {
            sql: format!("SELECT COUNT(*) AS cnt {ORPHANED_DOCUMENTS_FROM_WHERE}"),
            bindings: vec![SqlValue::Text(
                ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
            )],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let count = res
        .rows
        .first()
        .map_or(0, |r| usize::try_from(sql_u64(r, "cnt")).unwrap_or(0));
    Ok(count)
}

/// Core pending-writes query shared between Protobuf and JSON dispatchers.
#[inline(never)]
pub(crate) fn list_pending_writes_core<H: EngineHostCallbacks>(
    host: &H,
    limit: usize,
) -> Result<PendingWritesCoreResult, (&'static str, String)> {
    let lim_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut storage = HostStoragePort::new(host);

    let mut queued_updates = query_queued_updates(&mut storage, lim_i64)?;
    let queued_updates_total = count_sql_rows(
        &mut storage,
        r#"SELECT COUNT(*) AS cnt FROM (
             SELECT 1 FROM "document_history_updates"
             WHERE update_id IS NOT NULL
             GROUP BY app_kind, local_id
           )"#,
    )?;
    let mut pending_attachments = query_pending_attachments(&mut storage, lim_i64)?;
    let mut local_intents =
        list_unsynced_local_intents(&mut storage, limit).map_err(crate::cmd_errors::repo_err)?;
    let (held_places, held_only_count) = name_held_places(
        &mut storage,
        &mut queued_updates,
        &mut pending_attachments,
        &mut local_intents,
    )?;
    name_refused_folder_moves(
        &mut storage,
        &mut queued_updates,
        &mut pending_attachments,
        &mut local_intents,
    )?;
    let pending_attachments_total = count_sql_rows(
        &mut storage,
        r#"SELECT COUNT(*) AS cnt FROM "document_pending_attachments""#,
    )?;
    let local_intents_total = count_sql_rows(
        &mut storage,
        r#"SELECT COUNT(*) AS cnt FROM "local_intents" WHERE sync_status <> 'synced'"#,
    )?;
    let orphaned_document_ids = query_orphaned_document_ids(&mut storage, lim_i64)?;
    let orphaned_document_count = count_orphaned_documents(host)?;
    let retained_recovery_folder_ids = query_recovery_folder_ids(&mut storage, lim_i64)?;
    let retained_recovery_folder_count =
        crate::commands_projection::count_recovery_folders(host, None)?;
    let total_count = queued_updates_total
        + pending_attachments_total
        + local_intents_total
        + orphaned_document_count
        + retained_recovery_folder_count
        + held_only_count;

    Ok(PendingWritesCoreResult {
        queued_updates,
        pending_attachments,
        local_intents,
        orphaned_document_count,
        orphaned_document_ids,
        retained_recovery_folder_count,
        retained_recovery_folder_ids,
        total_count,
        held_places,
    })
}

/// Lists identity-wide pending local writes: queued Loro document updates,
/// pending attachment uploads, local structural intents, orphaned documents,
/// and retained recovery folders.
#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_list_pending_writes<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let limit = opt_limit(params, "limit", 500, 2000)?;
    let res = list_pending_writes_core(host, limit)?;
    let queued_updates: Vec<Value> = res
        .queued_updates
        .into_iter()
        .map(|u| {
            json!({
                "appKind": u.app_kind,
                "localId": u.local_id,
                "documentId": u.document_id,
                "containerId": u.container_id,
                "documentKind": u.document_kind,
                "title": u.title,
                "updateCount": u.update_count,
                "oldestCreatedAt": u.oldest_created_at,
                "newestCreatedAt": u.newest_created_at,
                "syncFailureCode": u.sync_failure_code,
                "syncFailureMessage": u.sync_failure_message,
            })
        })
        .collect();
    let pending_attachments: Vec<Value> = res
        .pending_attachments
        .into_iter()
        .map(|a| {
            json!({
                "localId": a.local_id,
                "slotId": a.slot_id,
                "name": a.name,
                "mimeType": a.mime_type,
                "byteLength": a.byte_length,
                "createdAt": a.created_at,
                "requeued": a.requeued,
                "documentId": a.document_id,
                "containerId": a.container_id,
                "title": a.title,
                "syncFailureCode": a.sync_failure_code,
            })
        })
        .collect();
    let local_intents: Vec<Value> = res
        .local_intents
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

    Ok(json!({
        "queuedUpdates": queued_updates,
        "pendingAttachments": pending_attachments,
        "localIntents": local_intents,
        "orphanedDocumentCount": res.orphaned_document_count,
        "orphanedDocumentIds": res.orphaned_document_ids,
        "retainedRecoveryFolderCount": res.retained_recovery_folder_count,
        "retainedRecoveryFolderIds": res.retained_recovery_folder_ids,
        "totalCount": res.total_count,
        "heldPlaces": crate::commands_held_places::held_places_json(res.held_places),
    }))
}

#[inline(never)]
fn query_queued_updates<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<QueuedUpdateRow>, (&'static str, String)> {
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
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(upd_res
        .rows
        .iter()
        .map(|row| QueuedUpdateRow {
            app_kind: sql_str(row, "app_kind").unwrap_or_default(),
            local_id: sql_str(row, "local_id").unwrap_or_default(),
            document_id: sql_str(row, "document_id"),
            container_id: sql_str(row, "container_id"),
            document_kind: sql_str(row, "document_kind"),
            title: sql_str(row, "title"),
            update_count: sql_u64(row, "update_count"),
            oldest_created_at: sql_str(row, "oldest_created_at"),
            newest_created_at: sql_str(row, "newest_created_at"),
            sync_failure_code: sql_str(row, "sync_failure_code"),
            sync_failure_message: sql_str(row, "sync_failure_message"),
        })
        .collect())
}

#[inline(never)]
fn query_pending_attachments<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<PendingAttachmentRow>, (&'static str, String)> {
    let att_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT
                      a.local_id, a.slot_id, a.name, a.mime_type, a.byte_length,
                      a.created_at, a.requeued, p.document_id, p.container_id, p.title,
                      d.sync_failure_code, d.sync_failure_message
                    FROM "document_pending_attachments" a
                    LEFT JOIN "documents" d
                      ON d.app_kind = 'documents' AND d.local_id = a.local_id
                    LEFT JOIN "document_projection" p ON p.local_id = a.local_id
                    ORDER BY a.created_at ASC, a.local_id ASC, a.slot_id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Integer(lim_i64)],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(att_res
        .rows
        .iter()
        .map(|row| PendingAttachmentRow {
            local_id: sql_str(row, "local_id").unwrap_or_default(),
            slot_id: sql_str(row, "slot_id").unwrap_or_default(),
            name: sql_str(row, "name").unwrap_or_default(),
            mime_type: sql_str(row, "mime_type"),
            byte_length: sql_u64(row, "byte_length"),
            created_at: sql_str(row, "created_at").unwrap_or_default(),
            requeued: sql_u64(row, "requeued") != 0,
            document_id: sql_str(row, "document_id"),
            container_id: sql_str(row, "container_id"),
            title: sql_str(row, "title"),
            sync_failure_code: None,
            document_has_sync_failure: sql_str(row, "sync_failure_code").is_some()
                || sql_str(row, "sync_failure_message").is_some(),
        })
        .collect())
}

/// Gives writes that wait behind a refused folder move that reason, unless they
/// or their note have a failure of their own.
#[inline(never)]
fn name_refused_folder_moves<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    updates: &mut [QueuedUpdateRow],
    attachments: &mut [PendingAttachmentRow],
    intents: &mut [LocalIntentRecord],
) -> Result<(), (&'static str, String)> {
    // A refused move is among the entries itself.
    if intents.is_empty() {
        return Ok(());
    }
    for (kind, code) in [
        (0u8, SyncRefusalCode::FolderMoveRefused.as_str()),
        (1, SyncRefusalCode::TwoFactorRequired.as_str()),
        #[cfg(feature = "billing")]
        (2, SyncRefusalCode::BillingPaused.as_str()),
    ] {
        let moves = match kind {
            1 => RefusedFolderMoves::load_waiting_for_two_factor(storage),
            #[cfg(feature = "billing")]
            2 => RefusedFolderMoves::load_paused_for_billing(storage),
            _ => RefusedFolderMoves::load(storage),
        }
        .map_err(crate::cmd_errors::repo_err)?;
        name_writes_behind(storage, &moves, code, updates, attachments, intents)?;
    }
    Ok(())
}

#[inline(never)]
fn name_writes_behind<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    refused: &RefusedFolderMoves,
    code: &str,
    updates: &mut [QueuedUpdateRow],
    attachments: &mut [PendingAttachmentRow],
    intents: &mut [LocalIntentRecord],
) -> Result<(), (&'static str, String)> {
    if refused.is_empty() {
        return Ok(());
    }
    let reason = || Some(code.to_owned());
    let mut failed = StringSet::new();
    for row in updates {
        let holds = if row.app_kind == CONTAINER_METADATA_APP_KIND {
            refused.hold_folder_name(&row.local_id)
        } else {
            let (document, folder) = (row.document_id.as_deref(), row.container_id.as_deref());
            refused.hold_document(&row.local_id, document, folder)
        };
        if row.sync_failure_code.is_some() || row.sync_failure_message.is_some() {
            let _ = failed.insert(row.local_id.clone());
        } else if holds {
            row.sync_failure_code = reason();
        }
    }
    for row in attachments {
        let (document, folder) = (row.document_id.as_deref(), row.container_id.as_deref());
        let holds = refused.hold_document(&row.local_id, document, folder);
        if holds
            && row.sync_failure_code.is_none()
            && !row.document_has_sync_failure
            && !failed.contains(&row.local_id)
        {
            row.sync_failure_code = reason();
        }
    }
    let ids: Vec<String> = intents.iter().map(|row| row.id.clone()).collect();
    let listed = list_intent_link_targets(storage, &ids).map_err(crate::cmd_errors::repo_err)?;
    for row in intents {
        let holds = match listed.get(&row.id) {
            Some(folders) => folders.iter().any(|folder| {
                folder.operation.is_wanted() && refused.hold_new_in(&folder.container_id)
            }),
            None => refused.hold_new_in(&row.target_container_id),
        };
        let is_tried = matches!(
            row.sync_status,
            LocalIntentSyncStatus::Pending | LocalIntentSyncStatus::Blocked
        );
        if holds && is_tried && row.failure_code.is_none() && row.hold == LocalIntentHold::None {
            row.failure_code = reason();
        }
    }
    Ok(())
}

#[inline(never)]
fn query_orphaned_document_ids<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    lim_i64: i64,
) -> Result<Vec<String>, (&'static str, String)> {
    let orphan_res = storage
        .exec(&SqlQuery {
            sql: format!(
                "SELECT d.local_id {ORPHANED_DOCUMENTS_FROM_WHERE} ORDER BY d.updated_at DESC, d.local_id ASC LIMIT ?2"
            ),
            bindings: vec![
                SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
                SqlValue::Integer(lim_i64),
            ],
        })
        .map_err(crate::cmd_errors::repo_err)?;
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
    let sql = r#"SELECT d.container_id FROM "dormant_container_metadata" d WHERE d.container_id <> '' AND NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = d.container_id) ORDER BY d.container_id ASC LIMIT ?1"#;
    let recovery_res = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: vec![SqlValue::Integer(lim_i64)],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(recovery_res
        .rows
        .iter()
        .filter_map(|r| sql_str(r, "container_id"))
        .collect())
}

/// Deletes/dismisses a local sync notice by id.
#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_dismiss_local_sync_notice<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let id = req_str(params, "id")?;
    let dismissed = delete_local_sync_notice(&mut HostStoragePort::new(host), id)
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(json!({ "id": id, "dismissed": dismissed }))
}
