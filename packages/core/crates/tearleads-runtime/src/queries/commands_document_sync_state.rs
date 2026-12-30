//! Per-document sync-state resolution (`LoadDocumentSyncState`).

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::sync::attention::{SyncAttentionCategory, SyncRefusalCode};
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::{
    DocumentSyncStatus, LoadDocumentSyncStateRequest, LoadDocumentSyncStateResponse,
    PendingWriteOperationKind, RefusedDocumentMove,
};

use super::{intent_operation_kind, return_container_id_of_move};
use crate::containers::commands_held_places::HeldPlaceRow;
use crate::documents::document_placements::orphaned_documents_from_where;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineProtoError, require_non_empty};
use crate::queries::commands_pending_writes::list_waiting_writes;
use crate::queries::commands_queries::{load_document_summary_core, sql_str};
use crate::read_transaction::ReadTransaction;

/// A refusal of the entry itself is shown before one that it only waits for.
pub(crate) fn leading_refusal_code(
    codes: impl IntoIterator<Item = Option<SyncRefusalCode>>,
) -> Option<SyncRefusalCode> {
    let mut waiting_fallback = None;
    for code in codes.into_iter().flatten() {
        if code != SyncRefusalCode::FolderMoveRefused {
            return Some(code);
        }
        let _ = waiting_fallback.get_or_insert(code);
    }
    waiting_fallback
}

fn leading_refusal_with_time(
    refusals: &[(Option<&str>, Option<&str>, Option<&str>)],
) -> (Option<SyncRefusalCode>, Option<String>, Option<String>) {
    let parsed: Vec<_> = refusals
        .iter()
        .map(|&(code, err, at)| (code.and_then(SyncRefusalCode::parse), err, at))
        .collect();
    let code = leading_refusal_code(parsed.iter().map(|it| it.0));
    let last_error = parsed
        .iter()
        .find_map(|&(c, err, _)| (c == code).then_some(err).flatten())
        .map(str::to_owned);
    let attempted_at = parsed
        .iter()
        .find_map(|&(c, _, at)| (c == code).then_some(at).flatten())
        .map(str::to_owned);
    (code, last_error, attempted_at)
}

/// The reason that is shown, with the error of that same reason. An error that
/// belongs to another reason is left out.
pub(crate) fn leading_refusal(
    refusals: &[(Option<&str>, Option<&str>)],
) -> (Option<SyncRefusalCode>, Option<String>) {
    let with_time: Vec<_> = refusals.iter().map(|&(c, e)| (c, e, None)).collect();
    let (code, err, _) = leading_refusal_with_time(&with_time);
    (code, err)
}

struct DocumentSyncRowRef {
    document_id: Option<String>,
    sync_failure_code: Option<String>,
    sync_failure_message: Option<String>,
    sync_failure_attempted_at: Option<String>,
}

impl DocumentSyncRowRef {
    fn is_remotely_purged(&self) -> bool {
        self.sync_failure_code.as_deref() == Some(SyncRefusalCode::RemotelyPurged.as_str())
    }

    fn blob_bytes_missing_code(&self) -> Option<&str> {
        (self.sync_failure_code.as_deref() == Some(SyncRefusalCode::BlobBytesMissing.as_str()))
            .then_some(SyncRefusalCode::BlobBytesMissing.as_str())
    }
}

fn query_document_sync_ref<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
) -> Result<DocumentSyncRowRef, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT document_id, sync_failure_code, sync_failure_message,
                           sync_failure_attempted_at
                    FROM "documents"
                    WHERE app_kind = 'documents' AND local_id = ?1 LIMIT 1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let Some(row) = res.rows.first() else {
        return Ok(DocumentSyncRowRef {
            document_id: None,
            sync_failure_code: None,
            sync_failure_message: None,
            sync_failure_attempted_at: None,
        });
    };
    Ok(DocumentSyncRowRef {
        document_id: sql_str(row, "document_id"),
        sync_failure_code: sql_str(row, "sync_failure_code"),
        sync_failure_message: sql_str(row, "sync_failure_message"),
        sync_failure_attempted_at: sql_str(row, "sync_failure_attempted_at"),
    })
}

/// The document's own move that the server refused, until the user ends it.
fn find_refused_document_move<'a>(
    intents: &'a [LocalIntentRecord],
    local_id: &str,
    document_id: Option<&str>,
) -> Option<(SyncRefusalCode, &'a LocalIntentRecord)> {
    let intent = intents.iter().find(|intent| {
        intent.lane == LocalIntentLane::DocumentPlacement
            && (intent.local_id.as_deref() == Some(local_id)
                || (intent.local_id.is_none()
                    && document_id.is_some_and(|did| intent.subject_id == did)))
            && intent.sync_status != LocalIntentSyncStatus::Synced
            && intent_operation_kind(&intent.intent_type) == PendingWriteOperationKind::Move
    })?;
    let code = intent
        .failure_code
        .as_deref()
        .and_then(SyncRefusalCode::parse)?;
    let ends_by_itself = code != SyncRefusalCode::TwoFactorRequired
        && code.category() == SyncAttentionCategory::Waiting;
    if ends_by_itself {
        return None;
    }
    // Of the document itself `write_access_denied` says that it can only be read.
    let effective = if code == SyncRefusalCode::WriteAccessDenied {
        SyncRefusalCode::MoveAccessDenied
    } else {
        code
    };
    Some((effective, intent))
}

fn is_orphaned_document<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
) -> Result<bool, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                "SELECT 1 {} AND d.local_id = ?2 LIMIT 1",
                orphaned_documents_from_where()
            ),
            bindings: vec![
                SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(!res.rows.is_empty())
}

pub(crate) fn load_document_sync_state_proto<H: EngineHostCallbacks>(
    host: &H,
    request: &LoadDocumentSyncStateRequest,
) -> Result<LoadDocumentSyncStateResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let _read = ReadTransaction::begin(host);
    load_document_sync_state(host, local_id).map_err(EngineProtoError::from_cmd_err)
}

fn blocked_empty_queue_sync_state(
    code: SyncRefusalCode,
    last_error: Option<String>,
    sync_failure_attempted_at: Option<String>,
) -> LoadDocumentSyncStateResponse {
    LoadDocumentSyncStateResponse {
        status: DocumentSyncStatus::Blocked.into(),
        category: Some(code.category().as_str().to_owned()),
        refusal_code: Some(code.as_str().to_owned()),
        last_error,
        sync_failure_attempted_at,
        ..LoadDocumentSyncStateResponse::default()
    }
}

fn load_empty_queue_sync_state<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    local_id: &str,
    doc_ref: &DocumentSyncRowRef,
    is_local_only: bool,
) -> Result<LoadDocumentSyncStateResponse, (&'static str, String)> {
    if doc_ref.is_remotely_purged() && is_orphaned_document(storage, local_id)? {
        return Ok(blocked_empty_queue_sync_state(
            SyncRefusalCode::RemotelyPurged,
            Some("Document was terminally purged on the server".to_owned()),
            None,
        ));
    }
    if doc_ref.blob_bytes_missing_code().is_some() {
        return Ok(blocked_empty_queue_sync_state(
            SyncRefusalCode::BlobBytesMissing,
            doc_ref.sync_failure_message.clone(),
            doc_ref.sync_failure_attempted_at.clone(),
        ));
    }
    Ok(LoadDocumentSyncStateResponse {
        status: if is_local_only {
            DocumentSyncStatus::LocalOnly
        } else {
            DocumentSyncStatus::Synced
        }
        .into(),
        ..LoadDocumentSyncStateResponse::default()
    })
}

#[inline(never)]
fn load_document_sync_state<H: EngineHostCallbacks>(
    host: &H,
    local_id: &str,
) -> Result<LoadDocumentSyncStateResponse, (&'static str, String)> {
    let summary = load_document_summary_core(host, local_id, false)?;
    let mut storage = HostStoragePort::new(host);
    let doc_ref = query_document_sync_ref(&mut storage, local_id)?;
    let doc_id = summary
        .as_ref()
        .and_then(|s| s.document_id.as_deref())
        .or(doc_ref.document_id.as_deref());
    let mut only_ids = vec![local_id.to_owned()];
    if let Some(id) = doc_id
        && id != local_id
    {
        only_ids.push(id.to_owned());
    }
    let only_json = serde_json::Value::from(only_ids).to_string();
    let waiting = list_waiting_writes(&mut storage, usize::MAX, Some(&only_json))?;
    let update = waiting
        .queued_updates
        .iter()
        .find(|u| u.app_kind == DOCUMENTS_APP_KIND && u.local_id == local_id)
        .or_else(|| {
            waiting
                .queued_updates
                .iter()
                .find(|u| u.app_kind != CONTAINER_METADATA_APP_KIND && u.local_id == local_id)
        });
    let mut att_count = 0_u32;
    let mut att_bytes = 0_u64;
    let mut first_att_code: Option<&str> = None;
    for att in waiting
        .pending_attachments
        .iter()
        .filter(|a| a.local_id == local_id)
    {
        if att_count == 0 {
            first_att_code = att.sync_failure_code.as_deref();
        }
        att_count = att_count.saturating_add(1);
        att_bytes = att_bytes.saturating_add(att.byte_length);
    }
    let refused = find_refused_document_move(&waiting.local_intents, local_id, doc_id);
    let held_place = waiting
        .held_places
        .into_iter()
        .find(|h| h.app_kind == DOCUMENTS_APP_KIND && h.local_id == local_id)
        .map(HeldPlaceRow::into_proto);
    if update.is_none() && att_count == 0 && refused.is_none() && held_place.is_none() {
        let is_local_only = summary.as_ref().is_some_and(|s| s.document_id.is_none());
        return load_empty_queue_sync_state(&mut storage, local_id, &doc_ref, is_local_only);
    }
    let (code, last_error, sync_failure_attempted_at) = leading_refusal_with_time(&[
        (
            held_place
                .as_ref()
                .map(|_| SyncRefusalCode::FolderPlaceChanged.as_str()),
            None,
            None,
        ),
        (
            update.and_then(|u| u.sync_failure_code.as_deref()),
            update.and_then(|u| u.sync_failure_message.as_deref()),
            update.and_then(|u| u.sync_failure_attempted_at.as_deref()),
        ),
        (first_att_code, None, None),
        (
            refused.map(|(c, _)| c.as_str()),
            refused.and_then(|(_, i)| i.last_error.as_deref()),
            refused.and_then(|(_, i)| i.last_attempted_at.as_deref()),
        ),
        (
            doc_ref.blob_bytes_missing_code(),
            doc_ref.sync_failure_message.as_deref(),
            doc_ref.sync_failure_attempted_at.as_deref(),
        ),
    ]);
    let refused_move = refused.map(|(_, intent)| RefusedDocumentMove {
        return_container_id: return_container_id_of_move(
            intent,
            summary.as_ref().and_then(|s| s.container_id.as_deref()),
        ),
    });
    Ok(LoadDocumentSyncStateResponse {
        status: if code.is_some() {
            DocumentSyncStatus::Blocked
        } else {
            DocumentSyncStatus::Pending
        }
        .into(),
        category: code.map(|c| c.category().as_str().to_owned()),
        refusal_code: code.map(|c| c.as_str().to_owned()),
        last_error,
        pending_update_count: update.map_or(0, |u| u.update_count),
        pending_attachment_count: att_count,
        pending_attachment_bytes: att_bytes,
        held_place,
        refused_move,
        sync_failure_attempted_at,
    })
}

#[cfg(test)]
#[path = "tests_document_sync_state.rs"]
mod tests;
