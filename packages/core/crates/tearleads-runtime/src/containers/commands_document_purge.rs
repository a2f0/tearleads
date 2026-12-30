//! Command handler for `purgeDocument`, which deletes one document for good.

use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::sync::purge_placement::ExpectedPurgePlacement;
use tearleads_proto::engine::v1::LocalCopyCondition;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
#[cfg(test)]
use crate::containers::commands_container_delete_purge::remote_mode_status_json;
use crate::containers::commands_container_delete_purge::{
    ContainerDeletePurgeSpec, start_delete_purge_tape_raw,
};
use crate::documents::commands_doc_lifecycle::delete_document_core;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

pub(crate) enum PurgeDocumentOutcome {
    Local {
        deleted: bool,
        document_id: String,
        purged_at: String,
    },
    Remote {
        effects: Vec<HostEffect>,
        workflow: Option<Value>,
    },
}

pub(crate) fn purge_document_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    local_id: &str,
    requested_doc_id: Option<&str>,
    expected_container_id: Option<&str>,
    expected_trash_id: Option<&str>,
) -> Result<PurgeDocumentOutcome, (&'static str, String)> {
    let now_ms = host.now_ms();
    let existing = {
        let mut storage = HostStoragePort::new(host);
        get_document(&mut storage, "documents", local_id).map_err(crate::cmd_errors::repo_err)?
    };
    if let (Some(stored_did), Some(req_did)) = (
        existing.as_ref().and_then(|d| d.document_id.as_deref()),
        requested_doc_id,
    ) && stored_did != req_did
    {
        return Err((
            "invalid_input",
            format!(
                "documentId '{req_did}' does not match stored documentId '{stored_did}' for '{local_id}'"
            ),
        ));
    }
    let effective_doc_id = existing
        .as_ref()
        .and_then(|d| d.document_id.as_deref())
        .or(requested_doc_id)
        .map(str::to_owned);
    let Some(server_doc_id) = effective_doc_id else {
        let deleted = if existing.is_some() {
            let (placement_holds, has_attachment_files) = {
                let mut storage = HostStoragePort::new(host);
                let holds = ExpectedPurgePlacement::local_document_matches(
                    &mut storage,
                    local_id,
                    expected_container_id,
                    expected_trash_id,
                )
                .map_err(crate::cmd_errors::repo_err)?;
                let has_blobs = if holds && state.blob_encryption.is_none() {
                    !list_pending_attachments(&mut storage, local_id)
                        .map_err(crate::cmd_errors::repo_err)?
                        .is_empty()
                        || list_attachment_blob_projections(&mut storage, local_id)
                            .map_err(crate::cmd_errors::repo_err)?
                            .iter()
                            .any(|row| !row.storage_key.is_empty())
                } else {
                    false
                };
                (holds, has_blobs)
            };
            if placement_holds {
                // Fail closed when attachments exist but no blob key is installed so
                // local files are never orphaned without a reclaim path.
                let purge_blobs = state.blob_encryption.is_some() || has_attachment_files;
                let out = delete_document_core(
                    host,
                    state,
                    local_id,
                    purge_blobs,
                    true,
                    LocalCopyCondition::NeverSent,
                    None,
                )?;
                if out.deleted {
                    state.primary_doc_cache.clear();
                }
                out.deleted
            } else {
                false
            }
        } else {
            false
        };
        return Ok(PurgeDocumentOutcome::Local {
            deleted,
            document_id: local_id.to_owned(),
            purged_at: format_epoch_ms_iso(now_ms),
        });
    };
    let mut storage = HostStoragePort::new(host);
    let expected = ExpectedPurgePlacement::document_in(
        &mut storage,
        local_id,
        &server_doc_id,
        expected_container_id,
        expected_trash_id,
    )
    .map_err(crate::cmd_errors::repo_err)?;
    let (effects, workflow) = start_delete_purge_tape_raw(
        host,
        state,
        ContainerDeletePurgeSpec::PurgeDocument {
            local_id: local_id.to_owned(),
            document_id: server_doc_id,
            expected,
        },
        "purgeDocument",
        now_ms,
    )?;
    Ok(PurgeDocumentOutcome::Remote { effects, workflow })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_purge_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let requested_doc_id = opt_str(params, "documentId")?;
    let expected_container_id = opt_str(params, "expectedContainerId")?;
    let expected_trash_id = opt_str(params, "expectedTrashId")?;
    match purge_document_core(
        host,
        state,
        local_id,
        requested_doc_id,
        expected_container_id,
        expected_trash_id,
    )? {
        PurgeDocumentOutcome::Local {
            deleted,
            document_id,
            purged_at,
        } => Ok(json!({
            "mode": "local",
            "deleted": deleted,
            "documentId": document_id,
            "purgedAt": purged_at,
            "reclaimedBlobStorageKeys": [],
        })),
        PurgeDocumentOutcome::Remote { effects, workflow } => {
            Ok(remote_mode_status_json(state, &effects, workflow.as_ref()))
        }
    }
}
