//! Pending local writes inspection (`listPendingWrites`) and orphaned document
//! counting.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort as _};
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_unsynced_local_intents,
};
use tearleads_client::repos::waiting_moves::RefusedFolderMoves;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::PendingLeaver;

use crate::containers::commands_held_places::{HeldPlaceRow, name_held_places};
use crate::documents::document_placements::orphaned_documents_from_where;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::commands_queries::{sql_str, sql_u64};
use crate::sync::intents::sync_failed_tries::FailedTry;

#[path = "commands_pending_writes_view.rs"]
pub(crate) mod view;

pub(crate) struct QueuedUpdateRow {
    pub(crate) app_kind: String,
    pub(crate) local_id: String,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) organization_id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) oldest_created_at: Option<String>,
    pub(crate) newest_created_at: Option<String>,
    pub(crate) update_count: u64,
    pub(crate) sync_failure_code: Option<String>,
    pub(crate) sync_failure_message: Option<String>,
    pub(crate) sync_failure_attempted_at: Option<String>,
    /// How the last try ended, if it is simply repeated.
    pub(crate) last_try: Option<FailedTry>,
}

pub(crate) struct PendingAttachmentRow {
    pub(crate) local_id: String,
    pub(crate) name: String,
    pub(crate) byte_length: u64,
    pub(crate) created_at: String,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) organization_id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) sync_failure_code: Option<String>,
    pub(crate) document_has_sync_failure: bool,
    /// How the last try ended, if it is simply repeated.
    pub(crate) last_try: Option<FailedTry>,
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
    pub(crate) held_places: Vec<HeldPlaceRow>,
    pub(crate) intent_organization_ids: StringMap<String>,
    /// How the last try of an intent ended, if it is simply repeated.
    pub(crate) intent_last_tries: StringMap<FailedTry>,
    /// What has to leave a folder before it is moved, by the ID of the folder's move.
    pub(crate) intent_leavers: StringMap<PendingLeaver>,
}

pub(crate) fn opt_text(value: Option<&str>) -> SqlValue {
    value.map_or(SqlValue::Null, |it| SqlValue::Text(it.to_owned()))
}

/// What waits to be sent, with the reason if it cannot be.
pub(crate) struct WaitingWrites {
    pub(crate) queued_updates: Vec<QueuedUpdateRow>,
    pub(crate) pending_attachments: Vec<PendingAttachmentRow>,
    pub(crate) local_intents: Vec<LocalIntentRecord>,
    pub(crate) held_places: Vec<HeldPlaceRow>,
    held_only_count: usize,
}

/// Lists at most `limit` of each kind of write that waits. `only` is a JSON array of local and
/// server IDs: it leaves out what is about anything else.
#[inline(never)]
pub(crate) fn list_waiting_writes<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    limit: usize,
    only: Option<&str>,
) -> Result<WaitingWrites, (&'static str, String)> {
    let bindings = [
        SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        opt_text(only),
    ];
    let mut queued_updates = query_queued_updates(storage, &bindings)?;
    let mut pending_attachments = query_pending_attachments(storage, &bindings)?;
    let mut local_intents =
        list_unsynced_local_intents(storage, limit, only).map_err(crate::cmd_errors::repo_err)?;
    let (held_places, held_only_count) = name_held_places(
        storage,
        only,
        &mut queued_updates,
        &mut pending_attachments,
        &mut local_intents,
    )?;
    name_refused_folder_moves(
        storage,
        &mut queued_updates,
        &mut pending_attachments,
        &mut local_intents,
    )?;
    Ok(WaitingWrites {
        queued_updates,
        pending_attachments,
        local_intents,
        held_places,
        held_only_count,
    })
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

/// Counts orphaned local documents (no container assignment and no link that
/// is shown, excluding system profile kinds).
#[inline(never)]
pub(crate) fn count_orphaned_documents<H: EngineHostCallbacks>(
    host: &H,
) -> Result<usize, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let res = storage
        .exec(&SqlQuery {
            sql: format!("SELECT COUNT(*) AS cnt {}", orphaned_documents_from_where()),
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

/// Core pending-writes query used by the Protobuf dispatcher.
#[inline(never)]
pub(crate) fn list_pending_writes_core<H: EngineHostCallbacks>(
    host: &H,
    limit: usize,
) -> Result<PendingWritesCoreResult, (&'static str, String)> {
    let lim_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut storage = HostStoragePort::new(host);

    let WaitingWrites {
        queued_updates,
        pending_attachments,
        local_intents,
        held_places,
        held_only_count,
    } = list_waiting_writes(&mut storage, limit, None)?;
    let queued_updates_total = count_sql_rows(
        &mut storage,
        r#"SELECT COUNT(*) AS cnt FROM (
             SELECT 1 FROM "document_history_updates"
             WHERE update_id IS NOT NULL
             GROUP BY app_kind, local_id
           )"#,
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
        crate::documents::commands_projection::count_recovery_folders(host, None)?;
    let total_count = queued_updates_total
        + pending_attachments_total
        + local_intents_total
        + orphaned_document_count
        + retained_recovery_folder_count
        + held_only_count;

    let intent_organization_ids = if local_intents.is_empty() {
        StringMap::new()
    } else {
        query_intent_organizations(&mut storage)?
    };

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
        intent_organization_ids,
        intent_last_tries: StringMap::new(),
        intent_leavers: StringMap::new(),
    })
}

fn outbound_sync_failure(row: &SqlRow) -> (Option<String>, Option<String>, Option<String>) {
    let code = sql_str(row, "sync_failure_code");
    if code.as_deref() == Some(SyncRefusalCode::BlobBytesMissing.as_str()) {
        return (None, None, None);
    }
    let msg = sql_str(row, "sync_failure_message");
    (code, msg, sql_str(row, "sync_failure_attempted_at"))
}

/// The live folder's organization comes first. The note's own copy may be outdated,
/// so it is used only without one. An empty text names none.
#[inline(never)]
fn query_queued_updates<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    limit_and_only: &[SqlValue; 2],
) -> Result<Vec<QueuedUpdateRow>, (&'static str, String)> {
    let upd_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT
                      u.app_kind, u.local_id, COUNT(*) AS update_count,
                      MIN(u.created_at) AS oldest_created_at,
                      MAX(u.created_at) AS newest_created_at,
                      d.document_id, d.sync_failure_code, d.sync_failure_message,
                      d.sync_failure_attempted_at,
                      p.container_id, p.title,
                      COALESCE(NULLIF(c.organization_id, ''), NULLIF(p.organization_id, ''))
                        AS organization_id
                    FROM "document_history_updates" u
                    LEFT JOIN "documents" d
                      ON d.app_kind = u.app_kind AND d.local_id = u.local_id
                    LEFT JOIN "document_projection" p
                      ON u.app_kind = 'documents' AND p.local_id = u.local_id
                    LEFT JOIN "containers" c
                      ON c.id = COALESCE(p.container_id, u.local_id)
                    WHERE u.update_id IS NOT NULL
                      AND (?2 IS NULL OR u.local_id IN (SELECT value FROM json_each(?2)))
                    GROUP BY u.app_kind, u.local_id
                    ORDER BY oldest_created_at ASC, u.local_id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: limit_and_only.to_vec(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(upd_res
        .rows
        .iter()
        .map(|row| {
            let (sync_failure_code, sync_failure_message, sync_failure_attempted_at) =
                outbound_sync_failure(row);
            QueuedUpdateRow {
                app_kind: sql_str(row, "app_kind").unwrap_or_default(),
                local_id: sql_str(row, "local_id").unwrap_or_default(),
                document_id: sql_str(row, "document_id"),
                container_id: sql_str(row, "container_id"),
                organization_id: sql_str(row, "organization_id"),
                title: sql_str(row, "title"),
                update_count: sql_u64(row, "update_count"),
                oldest_created_at: sql_str(row, "oldest_created_at"),
                newest_created_at: sql_str(row, "newest_created_at"),
                sync_failure_code,
                sync_failure_message,
                sync_failure_attempted_at,
                last_try: None,
            }
        })
        .collect())
}

/// Names the organization as [`query_queued_updates`] does.
#[inline(never)]
fn query_pending_attachments<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    limit_and_only: &[SqlValue; 2],
) -> Result<Vec<PendingAttachmentRow>, (&'static str, String)> {
    let att_res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT
                      a.local_id, a.name, a.byte_length,
                      a.created_at, p.document_id, p.container_id, p.title,
                      d.sync_failure_code, d.sync_failure_message,
                      COALESCE(NULLIF(c.organization_id, ''), NULLIF(p.organization_id, ''))
                        AS organization_id
                    FROM "document_pending_attachments" a
                    LEFT JOIN "documents" d
                      ON d.app_kind = 'documents' AND d.local_id = a.local_id
                    LEFT JOIN "document_projection" p ON p.local_id = a.local_id
                    LEFT JOIN "containers" c ON c.id = p.container_id
                    WHERE ?2 IS NULL OR a.local_id IN (SELECT value FROM json_each(?2))
                    ORDER BY a.created_at ASC, a.local_id ASC, a.slot_id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: limit_and_only.to_vec(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(att_res
        .rows
        .iter()
        .map(|row| {
            let (code, msg, _) = outbound_sync_failure(row);
            PendingAttachmentRow {
                local_id: sql_str(row, "local_id").unwrap_or_default(),
                name: sql_str(row, "name").unwrap_or_default(),
                byte_length: sql_u64(row, "byte_length"),
                created_at: sql_str(row, "created_at").unwrap_or_default(),
                document_id: sql_str(row, "document_id"),
                container_id: sql_str(row, "container_id"),
                organization_id: sql_str(row, "organization_id"),
                title: sql_str(row, "title"),
                sync_failure_code: None,
                document_has_sync_failure: code.is_some() || msg.is_some(),
                last_try: None,
            }
        })
        .collect())
}

/// The organization of each waiting intent's target folder, by intent id.
#[inline(never)]
fn query_intent_organizations<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
) -> Result<StringMap<String>, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT i.id, c.organization_id FROM "local_intents" i
                    JOIN "containers" c ON c.id = i.target_container_id
                    WHERE i.sync_status <> 'synced' AND c.organization_id <> ''"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(StringMap::from_pairs(res.rows.iter().filter_map(|row| {
        Some((sql_str(row, "id")?, sql_str(row, "organization_id")?))
    })))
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
    // The refused move itself may be of a folder that was not asked for.
    if updates.is_empty() && attachments.is_empty() && intents.is_empty() {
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
        let holds = if row.lane == LocalIntentLane::DocumentPlacement {
            listed.get(&row.id).is_some_and(|folders| {
                folders.iter().any(|folder| {
                    folder.operation.is_wanted() && refused.hold_new_in(&folder.container_id)
                })
            })
        } else {
            refused.hold_new_in(&row.target_container_id)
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
                "SELECT d.local_id {} ORDER BY d.updated_at DESC, d.local_id ASC LIMIT ?2",
                orphaned_documents_from_where()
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
