//! Pending-writes annotation and explicit user confirmation for unsent work
//! held because its folder's verified signed place changed (`document_typed_places`).

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};
use tearleads_client::repos::typed_places::confirm_held_place;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};
use tearleads_proto::engine::v1::{
    ConfirmHeldPlaceRequest, ConfirmHeldPlaceResponse, PendingHeldPlace,
};
use tearleads_viewmodels::slice::SliceId;

#[cfg(test)]
use crate::commands::req_str;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineProtoError, require_non_empty};
use crate::queries::commands_pending_writes::{PendingAttachmentRow, QueuedUpdateRow, opt_text};
use crate::queries::commands_queries::{sql_str, sql_u64};
use crate::session_state::WasmEngineState;

/// Internal held-place row before grouping onto its owning item or document.
pub(crate) struct HeldPlaceRow {
    pub(crate) app_kind: String,
    pub(crate) local_id: String,
    pub(crate) held_path: String,
    pub(crate) container_ids: Vec<String>,
    pub(crate) container_names: Vec<String>,
}

impl HeldPlaceRow {
    pub(crate) fn into_proto(self) -> PendingHeldPlace {
        PendingHeldPlace {
            held_path: self.held_path,
            container_ids: self.container_ids,
            container_names: self.container_names,
        }
    }
}

const CONFIRM_PLACE_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::DocumentSession,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

#[inline(never)]
fn container_display_name<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    id: &str,
) -> Result<String, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: "SELECT display_name v FROM containers WHERE id=?1 LIMIT 1".to_owned(),
            bindings: vec![SqlValue::Text(id.to_owned())],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res
        .rows
        .first()
        .and_then(|r| sql_str(r, "v"))
        .unwrap_or_default())
}

/// Annotates queued updates, pending attachments, and placement/container intents
/// whose unsent work is waiting on a verified signed folder path, returning each
/// active held place plus the count of held local-only items not represented by
/// any update, attachment, or intent row. `only` leaves out what has no ID in it, as in
/// [`list_unsynced_local_intents`](tearleads_client::repos::intents).
pub(crate) fn name_held_places<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    only: Option<&str>,
    updates: &mut [QueuedUpdateRow],
    attachments: &mut [PendingAttachmentRow],
    intents: &mut [LocalIntentRecord],
) -> Result<(Vec<HeldPlaceRow>, usize), (&'static str, String)> {
    let found = storage
        .exec(&SqlQuery {
            sql: "SELECT t.app_kind,t.local_id,t.held_path,d.document_id,(d.local_id IS NOT NULL AND d.document_id IS NULL) lo,(EXISTS(SELECT 1 FROM document_history_updates u WHERE u.app_kind=t.app_kind AND u.local_id=t.local_id AND u.update_id IS NOT NULL) OR EXISTS(SELECT 1 FROM document_pending_attachments a WHERE t.app_kind<>'container-metadata' AND a.local_id=t.local_id) OR EXISTS(SELECT 1 FROM local_intents i WHERE i.sync_status<>'synced' AND ((t.app_kind<>'container-metadata' AND i.lane='document.placement' AND (i.local_id=t.local_id OR (NULLIF(i.local_id,'') IS NULL AND d.document_id IS NOT NULL AND i.subject_id=d.document_id))) OR (t.app_kind='container-metadata' AND i.lane IN ('container.create','container.move') AND i.subject_id=t.local_id)))) hp FROM document_typed_places t LEFT JOIN documents d ON d.app_kind=t.app_kind AND d.local_id=t.local_id WHERE t.held_path IS NOT NULL AND (?1 IS NULL OR t.local_id IN (SELECT value FROM json_each(?1))) AND t.container_id=(SELECT MIN(container_id) FROM document_typed_places WHERE app_kind=t.app_kind AND local_id=t.local_id AND held_path IS NOT NULL) ORDER BY t.app_kind,t.local_id".to_owned(),
            bindings: vec![opt_text(only)],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    if found.rows.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let code = SyncRefusalCode::FolderPlaceChanged.as_str();
    let mut infos = Vec::new();
    let mut held_only_count = 0_usize;
    for row in &found.rows {
        let (Some(app_kind), Some(local_id), Some(held_path)) = (
            sql_str(row, "app_kind"),
            sql_str(row, "local_id"),
            sql_str(row, "held_path"),
        ) else {
            continue;
        };
        let doc_id = sql_str(row, "document_id");
        let is_local_only = sql_u64(row, "lo") != 0;
        let has_pending_in_db = sql_u64(row, "hp") != 0;
        let mut has_row = false;
        for u in updates.iter_mut() {
            if u.app_kind == app_kind && u.local_id == local_id {
                has_row = true;
                if u.sync_failure_code.is_none() && u.sync_failure_message.is_none() {
                    u.sync_failure_code = Some(code.to_owned());
                }
            }
        }
        if app_kind != CONTAINER_METADATA_APP_KIND {
            for a in attachments.iter_mut() {
                if a.local_id == local_id {
                    has_row = true;
                    if a.sync_failure_code.is_none() && !a.document_has_sync_failure {
                        a.sync_failure_code = Some(code.to_owned());
                    }
                }
            }
        }
        for intent in intents.iter_mut() {
            let intent_matches = if app_kind == CONTAINER_METADATA_APP_KIND {
                matches!(
                    intent.lane,
                    LocalIntentLane::ContainerCreate | LocalIntentLane::ContainerMove
                ) && intent.subject_id == local_id
            } else {
                intent.lane == LocalIntentLane::DocumentPlacement
                    && match intent.local_id.as_deref() {
                        Some(lid) => lid == local_id,
                        None => doc_id.as_deref() == Some(intent.subject_id.as_str()),
                    }
            };
            if intent_matches {
                if app_kind != CONTAINER_METADATA_APP_KIND && intent.local_id.is_none() {
                    intent.local_id = Some(local_id.clone());
                }
                has_row = true;
                if matches!(
                    intent.sync_status,
                    LocalIntentSyncStatus::Pending | LocalIntentSyncStatus::Blocked
                ) && intent.failure_code.is_none()
                    && intent.hold == LocalIntentHold::None
                {
                    intent.failure_code = Some(code.to_owned());
                }
            }
        }
        if !has_row && !has_pending_in_db && !is_local_only {
            continue;
        }
        if !has_pending_in_db && is_local_only {
            held_only_count += 1;
        }
        let mut container_ids = Vec::new();
        let mut container_names = Vec::new();
        for cid in held_path.rsplit('/') {
            if cid.is_empty() {
                continue;
            }
            container_names.push(container_display_name(storage, cid)?);
            container_ids.push(cid.to_owned());
        }
        infos.push(HeldPlaceRow {
            app_kind,
            local_id,
            held_path,
            container_ids,
            container_names,
        });
    }
    Ok((infos, held_only_count))
}

/// Confirms the verified signed place `held_path` that the user was shown for
/// `(app_kind, local_id)`, clears the hold if it still matches, and wakes the
/// corresponding sync lanes so held work can leave immediately.
pub(crate) fn confirm_held_place_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    app_kind: &str,
    local_id: &str,
    held_path: &str,
) -> Result<bool, (&'static str, String)> {
    if !matches!(app_kind, DOCUMENTS_APP_KIND | CONTAINER_METADATA_APP_KIND) {
        return Err(("invalid_params", "unsupported appKind".to_owned()));
    }
    let mut storage = HostStoragePort::new(host);
    if !confirm_held_place(&mut storage, app_kind, local_id, held_path)
        .map_err(crate::cmd_errors::repo_err)?
    {
        return Ok(false);
    }
    if let Some(ref mut sync) = state.sync {
        sync.resume_writes_after_moves(host);
        sync.engine.scheduler_mut().clear_backoff("struct:intents");
        sync.request_local_intents_replay();
        let wake = storage
            .exec(&SqlQuery {
                sql: "SELECT COALESCE((SELECT document_id FROM documents WHERE app_kind=?1 AND local_id=?2),CASE WHEN ?1='container-metadata' THEN (SELECT metadata_document_id FROM containers WHERE id=?2) END) d,EXISTS(SELECT 1 FROM document_history_updates WHERE app_kind=?1 AND local_id=?2 AND update_id IS NOT NULL) h,EXISTS(SELECT 1 FROM document_pending_attachments WHERE local_id=?2) a".to_owned(),
                bindings: vec![
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                ],
            })
            .map_err(crate::cmd_errors::repo_err)?;
        if let Some(row) = wake.rows.first()
            && let Some(document_id) = sql_str(row, "d")
        {
            if app_kind == CONTAINER_METADATA_APP_KIND {
                sync.request_metadata_document_sync(local_id.to_owned(), document_id);
            } else {
                if sql_u64(row, "h") != 0 {
                    sync.request_document_sync(local_id.to_owned(), document_id.clone());
                }
                if sql_u64(row, "a") != 0 {
                    sync.engine
                        .scheduler_mut()
                        .clear_backoff(&["blob:", &document_id].concat());
                    sync.request_attachment_sync(local_id.to_owned(), document_id);
                }
            }
        }
    }
    state.bump_slices(CONFIRM_PLACE_SLICES);
    Ok(true)
}

pub(crate) fn confirm_held_place_proto<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    req: &ConfirmHeldPlaceRequest,
) -> Result<ConfirmHeldPlaceResponse, EngineProtoError> {
    let confirmed = confirm_held_place_core(
        host,
        state,
        require_non_empty(&req.app_kind, "appKind")?,
        require_non_empty(&req.local_id, "localId")?,
        require_non_empty(&req.held_path, "heldPath")?,
    )
    .map_err(EngineProtoError::from_cmd_err)?;
    Ok(ConfirmHeldPlaceResponse { confirmed })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn held_places_json(items: Vec<HeldPlaceRow>) -> Vec<Value> {
    items
        .into_iter()
        .map(|h| {
            json!({
                "appKind": h.app_kind,
                "localId": h.local_id,
                "heldPath": h.held_path,
                "containerIds": h.container_ids,
                "containerNames": h.container_names,
            })
        })
        .collect()
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_confirm_held_place<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let confirmed = confirm_held_place_core(
        host,
        state,
        req_str(params, "appKind")?,
        req_str(params, "localId")?,
        req_str(params, "heldPath")?,
    )?;
    Ok(json!({ "confirmed": confirmed }))
}
