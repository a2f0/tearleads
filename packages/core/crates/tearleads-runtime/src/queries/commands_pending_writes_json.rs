//! The write queue as JSON, for the tests that call commands by name.

use serde_json::{Value, json};
use tearleads_client::repos::intents::{LocalIntentHold, delete_local_sync_notice};

use crate::commands::{opt_limit, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::commands_pending_writes::list_pending_writes_core;

/// Lists identity-wide pending local writes: queued Loro document updates,
/// pending attachment uploads, local structural intents, orphaned documents,
/// and retained recovery folders.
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
                "name": a.name,
                "byteLength": a.byte_length,
                "createdAt": a.created_at,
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
                "lastAttemptedAt": r.last_attempted_at,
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
        "intentOrganizationIds": Value::Object(
            res.intent_organization_ids
                .into_sorted_vec()
                .into_iter()
                .map(|(k, v)| (k, Value::String(v)))
                .collect(),
        ),
        "heldPlaces": crate::containers::commands_held_places::held_places_json(res.held_places),
    }))
}

/// Deletes/dismisses a local sync notice by id.
pub(crate) fn cmd_dismiss_local_sync_notice<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let id = req_str(params, "id")?;
    let dismissed = delete_local_sync_notice(&mut HostStoragePort::new(host), id)
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(json!({ "id": id, "dismissed": dismissed }))
}
