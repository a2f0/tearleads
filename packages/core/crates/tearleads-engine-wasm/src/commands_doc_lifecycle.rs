//! Document lifecycle (delete, container link replacement, history listing)
//! commands for `tearleads-engine-wasm`.

use std::collections::BTreeSet;

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, delete_document_local_records, get_document, get_document_projection,
    is_storage_key_referenced_by_any_attachment, list_document_container_links,
    replace_document_container_links, update_document_projection_container,
};
#[cfg(test)]
use tearleads_client::repos::history::list_history_tail_updates_bounded;
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_client::repos::intents::count_document_local_intents;
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_engine::materializer::delete_document_projections;
use tearleads_proto::engine::v1::LocalCopyCondition;

#[cfg(test)]
use crate::commands::{opt_bool, opt_limit, req_str};
use crate::commands_backup::HostEncryptedBlobStore;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

pub(crate) struct DeleteDocumentCoreOutput {
    pub(crate) deleted: bool,
    pub(crate) purged_blob_count: u64,
    pub(crate) failed_blob_keys: Vec<String>,
}

enum DocDeleteOutcome {
    /// It is no longer what the caller was shown.
    Changed,
    PendingWrites {
        updates: usize,
        intents: u64,
        attachments: usize,
    },
    Deleted {
        existed: bool,
        server_doc_id: Option<String>,
        reclaimable: Vec<String>,
    },
}

#[allow(clippy::too_many_arguments)]
fn delete_document_with_store<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    local_id: &str,
    purge_blobs: bool,
    force: bool,
    only_if: LocalCopyCondition,
    mut blob_store: Option<HostEncryptedBlobStore<'_, H>>,
) -> Result<DeleteDocumentCoreOutput, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let outcome = run_in_savepoint(&mut storage, "engine_delete_doc", |tx| {
        let server_id = get_document(tx, "documents", local_id)?.and_then(|doc| doc.document_id);
        let is_as_shown = match only_if {
            LocalCopyCondition::Unspecified => true,
            LocalCopyCondition::NeverSent => server_id.is_none(),
            LocalCopyCondition::WithoutFolder => get_document_projection(tx, local_id)?
                .is_none_or(|shown| shown.container_id.is_none()),
        };
        if !is_as_shown {
            return Ok(DocDeleteOutcome::Changed);
        }
        let pending_atts = list_pending_attachments(tx, local_id)?;
        if !force {
            let queued = list_queued_history_updates(tx, "documents", local_id)?;
            let pending_intents = count_document_local_intents(tx, local_id, server_id.as_deref())?;
            if !queued.is_empty() || pending_intents > 0 || !pending_atts.is_empty() {
                return Ok(DocDeleteOutcome::PendingWrites {
                    updates: queued.len(),
                    intents: pending_intents,
                    attachments: pending_atts.len(),
                });
            }
        }
        let candidate_keys: BTreeSet<String> = if purge_blobs {
            let mut keys: BTreeSet<String> = tearleads_core::canonical::collect_btree_set(
                list_attachment_blob_projections(tx, local_id)?
                    .into_iter()
                    .map(|row| row.storage_key),
            );
            for pending in pending_atts {
                keys.insert(pending.storage_key);
            }
            keys
        } else {
            BTreeSet::new()
        };
        delete_document_projections(tx, local_id)?;
        let existed = delete_document_local_records(tx, "documents", local_id)?;
        let mut reclaimable = Vec::new();
        for key in &candidate_keys {
            if !is_storage_key_referenced_by_any_attachment(tx, key)? {
                reclaimable.push(key.clone());
            }
        }
        Ok(DocDeleteOutcome::Deleted {
            existed,
            server_doc_id: server_id,
            reclaimable,
        })
    })
    .map_err(crate::cmd_errors::repo_err)?;

    let (deleted, server_doc_id, unreferenced_keys) = match outcome {
        DocDeleteOutcome::Changed => {
            return Ok(DeleteDocumentCoreOutput {
                deleted: false,
                purged_blob_count: 0,
                failed_blob_keys: Vec::new(),
            });
        }
        DocDeleteOutcome::PendingWrites {
            updates,
            intents,
            attachments,
        } => {
            return Err((
                "pending_local_writes",
                format!(
                    "cannot delete document '{local_id}' with {updates} unsynced updates, {intents} pending intents, and {attachments} pending attachments; pass force: true to discard"
                ),
            ));
        }
        DocDeleteOutcome::Deleted {
            existed,
            server_doc_id,
            reclaimable,
        } => (existed, server_doc_id, reclaimable),
    };

    if let Some(ref mut sync) = state.sync {
        let matches_doc = |(lid, did): &(String, String)| {
            lid == local_id || server_doc_id.as_deref().is_some_and(|sid| did == sid)
        };
        sync.pending_document_syncs
            .retain(|_, item| !matches_doc(item));
        sync.pending_attachment_syncs
            .retain(|_, item| !matches_doc(item));
        sync.engine
            .drop_document_lanes(local_id, server_doc_id.as_deref());
        sync.driver
            .cancel_inflight_document_op(local_id, server_doc_id.as_deref());
    }

    let mut purged_blob_count = 0_u64;
    let mut failed_blob_keys = Vec::new();
    if let Some(ref mut blobs) = blob_store {
        for key in &unreferenced_keys {
            if blobs.delete_blob(key).is_ok() {
                purged_blob_count = purged_blob_count.saturating_add(1);
            } else {
                failed_blob_keys.push(key.clone());
            }
        }
    }

    Ok(DeleteDocumentCoreOutput {
        deleted,
        purged_blob_count,
        failed_blob_keys,
    })
}

/// With `only_if` a copy that has changed since the caller read it stays, and
/// counts as not deleted.
#[allow(clippy::too_many_arguments)]
pub(crate) fn delete_document_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    local_id: &str,
    purge_blobs: bool,
    force: bool,
    only_if: LocalCopyCondition,
    encryption: Option<(&[u8], &str)>,
) -> Result<DeleteDocumentCoreOutput, (&'static str, String)> {
    let blob_store = if purge_blobs {
        Some(
            state
                .resolve_blob_encryption_raw(encryption)?
                .open_store(host)?,
        )
    } else {
        None
    };
    delete_document_with_store(
        host,
        state,
        local_id,
        purge_blobs,
        force,
        only_if,
        blob_store,
    )
}

/// Local-only document purge (removes local SQLite document, projection,
/// intent, revalidation, and discovery rows plus unreferenced blobs; does not
/// queue a server-side delete mutation).
#[cfg(test)]
pub(crate) fn cmd_delete_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let purge_blobs = opt_bool(params, "purgeBlobs", false)?;
    let force = opt_bool(params, "force", false)?;
    let blob_store = if purge_blobs {
        Some(state.open_encrypted_blob_store(host, params)?)
    } else {
        None
    };
    let out = delete_document_with_store(
        host,
        state,
        local_id,
        purge_blobs,
        force,
        LocalCopyCondition::Unspecified,
        blob_store,
    )?;
    Ok(json!({
        "localId": local_id,
        "deleted": out.deleted,
        "purgedBlobCount": out.purged_blob_count,
        "failedBlobKeys": out.failed_blob_keys,
    }))
}

pub(crate) fn set_document_container_links_core<H: EngineHostCallbacks>(
    host: &H,
    local_id: &str,
    raw_container_ids: &[String],
) -> Result<Vec<String>, (&'static str, String)> {
    let mut container_ids = Vec::with_capacity(raw_container_ids.len());
    for cid in raw_container_ids {
        if cid.is_empty() {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "every containerId must be a non-empty string",
            ));
        }
        if !container_ids.iter().any(|existing| existing == cid) {
            container_ids.push(cid.clone());
        }
    }
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let mut storage = HostStoragePort::new(host);
    let Some(existing) =
        get_document(&mut storage, "documents", local_id).map_err(crate::cmd_errors::repo_err)?
    else {
        return Err(("not_found", format!("document '{local_id}' not found")));
    };
    if matches!(
        existing.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Err((
            "document_remotely_purged",
            format!("cannot relink terminally purged document '{local_id}'"),
        ));
    }
    let pauses = read_org_sync_pause_state(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    if !pauses.paused.is_empty() {
        let existing_links = list_document_container_links(&mut storage, local_id)
            .map_err(crate::cmd_errors::repo_err)?;
        for cid in existing_links.iter().chain(container_ids.iter()) {
            let blocked =
                match get_container(&mut storage, cid).map_err(crate::cmd_errors::repo_err)? {
                    Some(c) => pauses.paused.contains(&c.organization_id),
                    None => true,
                };
            if blocked {
                return Err((
                    "org_sync_paused",
                    format!(
                        "cannot relink document '{local_id}' while container '{cid}' org is paused"
                    ),
                ));
            }
        }
    }
    let refs: Vec<&str> = container_ids.iter().map(String::as_str).collect();
    let primary = refs.first().copied();
    run_in_savepoint(&mut storage, "engine_relink_doc", |tx| {
        replace_document_container_links(tx, local_id, &refs, &now_iso)?;
        update_document_projection_container(tx, local_id, primary, &now_iso)?;
        Ok(())
    })
    .map_err(crate::cmd_errors::repo_err)?;
    Ok(container_ids)
}

/// Local-only projection container-link update: the first element of
/// `containerIds` becomes the primary `document_projection.container_id` (or
/// `null` when `containerIds` is empty, unassigning the document from all
/// containers), while `listDocumentContainerLinks` returns linked IDs in
/// canonical sorted order. Does not queue a server link-set mutation intent.
#[cfg(test)]
pub(crate) fn cmd_set_document_container_links<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let Some(arr) = params.get("containerIds").and_then(Value::as_array) else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "missing required 'containerIds' array",
        ));
    };
    let mut raw_ids = Vec::with_capacity(arr.len());
    for raw in arr {
        let Some(cid) = raw.as_str().filter(|s| !s.is_empty()) else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "every containerId must be a non-empty string",
            ));
        };
        raw_ids.push(cid.to_owned());
    }
    let container_ids = set_document_container_links_core(host, local_id, &raw_ids)?;
    Ok(json!({
        "localId": local_id,
        "containerIds": container_ids,
    }))
}

#[cfg(test)]
pub(crate) fn cmd_list_document_container_links<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let mut storage = HostStoragePort::new(host);
    let links = list_document_container_links(&mut storage, local_id)
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(json!({ "containerIds": links }))
}

pub(crate) fn history_update_state_parts(
    state: HistoryUpdateState,
) -> (&'static str, Option<&'static str>, Option<String>, i64) {
    match state {
        HistoryUpdateState::QueuedLocal {
            update_id,
            rekey_count,
            ..
        } => ("queued_local", Some("local"), Some(update_id), rekey_count),
        HistoryUpdateState::Outbox {
            update_id,
            rekey_count,
            ..
        } => ("outbox", Some("outbox"), Some(update_id), rekey_count),
        HistoryUpdateState::SettledTail {
            origin,
            rekey_count,
        } => ("settled", Some(origin.as_str()), None, rekey_count),
    }
}

/// Lists bounded replayable document history tail updates (`origin <> 'outbox'`,
/// so outbox rows are never returned by this query).
#[cfg(test)]
pub(crate) fn cmd_list_document_history<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let include_payloads = opt_bool(params, "includePayloads", false)?;
    let limit = opt_limit(params, "limit", 500, 5000)?;
    let mut storage = HostStoragePort::new(host);
    let updates = list_history_tail_updates_bounded(
        &mut storage,
        "documents",
        local_id,
        include_payloads,
        limit,
    )
    .map_err(crate::cmd_errors::repo_err)?;
    let items: Vec<Value> = updates
        .into_iter()
        .map(|u| {
            let (status, origin, update_id, rekey_count) = history_update_state_parts(u.state);
            let mut obj = json!({
                "id": u.id,
                "status": status,
                "origin": origin,
                "updateId": update_id,
                "rekeyCount": rekey_count,
                "createdAt": u.created_at,
            });
            if include_payloads && let Some(map) = obj.as_object_mut() {
                map.insert("updateData".to_owned(), Value::String(u.update_data));
            }
            obj
        })
        .collect();
    Ok(json!({ "updates": items }))
}
