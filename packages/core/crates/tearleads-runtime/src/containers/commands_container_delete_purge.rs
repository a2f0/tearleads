//! Command handlers and tape-driven remote workflow executor for
//! `deleteContainer`, `purgeContainer`, and `emptyTrash`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringSet;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    PurgeContainerOutcome as EnginePurgeContainerOutcome, delete_container_on_server,
    delete_local_only_container, ensure_container_locally_empty, purge_container_tree_local,
    purge_container_tree_remote, purge_local_document_rows, selection_for_remote_purge,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};
use tearleads_engine::sync::purge_run::PurgeRun;
use tearleads_engine::sync::purge_selection::PurgeSelection;

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote::commands_remote::RemoteTapeRawOutput;
use crate::remote::remote_tape::{RemoteTapeSpec, RemoteWorkflowStart};
use crate::session_state::WasmEngineState;
use crate::sync::sync_effects::StepHttpPort;

const PURGE_INVALIDATION_SLICES: &[&str] = &[
    "explorer",
    "document-session",
    "document-history",
    "calendar",
    "favorites",
    "contacts",
    "org-manager",
    "sync-queues",
    "system-monitor",
];

/// Typed tape workflow spec for remote container deletion, purge, and Trash emptying.
/// What was selected is read once, at the start, and not again by each replay.
#[derive(Debug, Clone)]
pub(crate) enum ContainerDeletePurgeSpec {
    Delete {
        container_id: String,
        required_ancestor_id: Option<String>,
    },
    /// `purgeContainer`, or `emptyTrash` if it keeps its root.
    PurgeTree(Box<PurgeRun>),
    PurgeDocument {
        local_id: String,
        document_id: String,
        expected: ExpectedPurgePlacement,
    },
}

impl ContainerDeletePurgeSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        self.operation().wire_name()
    }
}

fn require_executor<'a>(
    executor: Option<&'a mut DefaultSyncLaneExecutor>,
    op: &str,
) -> Result<&'a mut DefaultSyncLaneExecutor, SyncError> {
    executor.ok_or_else(|| {
        SyncError::Protocol(format!(
            "{op} requires installed sync credentials (call syncInstallCredentials)"
        ))
    })
}

/// Executes a tape-driven remote `deleteContainer`, `purgeContainer`, or `emptyTrash`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_container_delete_purge<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &ContainerDeletePurgeSpec,
    max_requests: usize,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let payload = match spec {
        ContainerDeletePurgeSpec::Delete {
            container_id,
            required_ancestor_id,
        } => {
            let exec = require_executor(executor, spec.operation_name())?;
            let out = delete_container_on_server(
                exec,
                storage,
                client,
                rng,
                held,
                container_id,
                required_ancestor_id.as_deref(),
                now_iso,
            )?;
            tearleads_engine::json_obj! {
                "mode": "remote",
                "containerId": out.container_id,
                "deleted": true,
                "deletedAt": out.deleted_at,
            }
        }
        ContainerDeletePurgeSpec::PurgeTree(run) => {
            let exec = require_executor(executor, spec.operation_name())?;
            let out = purge_container_tree_remote(
                exec,
                storage,
                client,
                &PureRustBulkCrypto,
                rng,
                held,
                run,
                max_requests,
                now_iso,
            )?;
            let left = out.not_reached.as_deref();
            tearleads_engine::json_obj! {
                "mode": "remote",
                "rootContainerId": out.root_container_id,
                "purgedDocumentCount": out.purged_document_count,
                "unlinkedDocumentCount": out.unlinked_document_count,
                "keptDocumentCount": out.kept_document_count,
                "keptContainerIds": out.kept_container_ids,
                "deletedContainerIds": out.deleted_container_ids,
                "notReachedCount": left.map_or(0, PurgeSelection::remaining_count),
                "continuation": left.map(PurgeSelection::continuation),
            }
        }
        ContainerDeletePurgeSpec::PurgeDocument {
            local_id,
            document_id,
            expected,
        } => {
            let exec = require_executor(executor, spec.operation_name())?;
            let outcome = exec.purge_document(
                storage,
                client,
                rng,
                held,
                "documents",
                local_id,
                document_id,
                expected,
                now_iso,
            )?;
            if let DocumentPurgeOutcome::Purged(committed) = outcome {
                let evicted =
                    tearleads_core::canonical::StringSet::from_iter([document_id.clone()]);
                exec.evict_document_projections(&evicted);
                purge_local_document_rows(storage, local_id)?;
                tearleads_engine::json_obj! {
                    "mode": "remote",
                    "documentId": document_id,
                    "purgedAt": committed.purge_checkpoint.updated_at,
                    "reclaimedBlobStorageKeys": committed.reclaimed_blob_storage_keys,
                }
            } else {
                tearleads_engine::json_obj! { "mode": "remote", "keptDocumentId": document_id }
            }
        }
    };
    Ok((payload, PURGE_INVALIDATION_SLICES.to_vec()))
}

fn drop_purged_document_sync_entries(
    rt: &mut crate::sync::sync_runtime::WasmSyncRuntime,
    local_id: Option<&str>,
    document_id: &str,
) {
    let matches = |lid: &str, doc_id: &str| {
        local_id.is_some_and(|l| !l.is_empty() && lid == l) || doc_id == document_id
    };
    rt.pending_document_syncs
        .retain(|_, (lid, doc_id)| !matches(lid, doc_id));
    rt.pending_attachment_syncs
        .retain(|_, (lid, doc_id)| !matches(lid, doc_id));
    rt.engine
        .drop_document_lanes(local_id.unwrap_or(""), Some(document_id));
}

/// Drops queued sync lanes for containers and documents removed by a remote
/// delete/purge/emptyTrash workflow and marks the primary-document summary cache
/// dirty for `WasmEngineState`.
pub(crate) fn on_remote_container_delete_purge_committed<H: EngineHostCallbacks>(
    host: &H,
    rt: &mut crate::sync::sync_runtime::WasmSyncRuntime,
    purged_local_id: Option<&str>,
    payload: &Value,
) {
    let mut ids = StringSet::new();
    if let Some(cid) = payload.get("containerId").and_then(Value::as_str)
        && !cid.is_empty()
    {
        ids.insert(cid.to_owned());
    }
    if let Some(arr) = payload.get("deletedContainerIds").and_then(Value::as_array) {
        for entry in arr {
            if let Some(cid) = entry.as_str()
                && !cid.is_empty()
            {
                ids.insert(cid.to_owned());
            }
        }
    }
    if !ids.is_empty() {
        rt.engine.drop_container_lanes(&ids);
    }
    if let Some(did) = payload.get("documentId").and_then(Value::as_str)
        && !did.is_empty()
    {
        drop_purged_document_sync_entries(rt, purged_local_id, did);
    }
    if payload
        .get("purgedDocumentCount")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        > 0
    {
        let mut candidates: Vec<(String, String)> = rt
            .engine
            .tracked_document_lane_pairs(false)
            .into_iter()
            .map(|(_, lid, did)| (lid, did))
            .collect();
        for (lid, did) in rt
            .pending_document_syncs
            .values()
            .chain(rt.pending_attachment_syncs.values())
        {
            let pair = (lid.clone(), did.clone());
            if !candidates.contains(&pair) {
                candidates.push(pair);
            }
        }
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let app_kind = rt.engine.config().app_kind.clone();
        for (lid, did) in candidates {
            let purged = tearleads_client::repos::checkpoints::get_document_purge_checkpoint(
                &mut storage,
                &did,
            )
            .is_ok_and(|cp| cp.is_some())
                && tearleads_engine::sync::false_deletions::doubtful_deletion_organizations(
                    &mut storage,
                    &did,
                )
                .is_ok_and(|orgs| orgs.is_empty())
                && tearleads_client::repos::documents::get_document(&mut storage, &app_kind, &lid)
                    .is_ok_and(|doc| {
                        doc.is_none_or(|doc| {
                            matches!(
                                doc.sync_failure,
                                tearleads_client::repos::documents::DocumentSyncFailure::RemotelyPurged { .. }
                            )
                        })
                    });
            if purged {
                drop_purged_document_sync_entries(rt, Some(&lid), &did);
            }
        }
    }
    rt.primary_doc_cache_dirty = true;
}

/// Typed outcome for `deleteContainer` shared by Protobuf and JSON handlers.
pub(crate) enum DeleteContainerOutcome {
    Local {
        container_id: String,
    },
    Remote {
        effects: Vec<HostEffect>,
        workflow: Option<Value>,
    },
}

/// Typed outcome for `purgeContainer` / `emptyTrash` shared by Protobuf and JSON handlers.
pub(crate) enum PurgeContainerOutcome {
    Local(EnginePurgeContainerOutcome),
    Remote {
        effects: Vec<HostEffect>,
        workflow: Option<Value>,
    },
}

pub(crate) fn start_delete_purge_tape_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    spec: ContainerDeletePurgeSpec,
    label: &str,
    now_ms: u64,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let rt = state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            format!("remote {label} requires an initialized authenticated sync runtime"),
        )
    })?;
    if rt.executor.is_none() {
        return Err((
            "sync_credentials_missing",
            format!(
                "remote {label} requires installed sync credentials (call syncInstallCredentials)"
            ),
        ));
    }
    let result = rt.start_remote_workflow(
        host,
        RemoteWorkflowStart {
            spec: RemoteTapeSpec::ContainerDeletePurge(Box::new(spec)),
            now_ms,
            now_iso: format_epoch_ms_iso(now_ms),
            claim_token_digest: None,
        },
    )?;
    if rt.take_primary_doc_cache_dirty() {
        state.primary_doc_cache.clear();
    }
    Ok(result)
}

fn ensure_container_intents_idle(
    state: &WasmEngineState,
    container_id: &str,
    action: &str,
) -> Result<(), (&'static str, String)> {
    crate::containers::commands_container_mutations::ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        action,
    )?;
    crate::containers::commands_container_mutations::ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerMove,
        container_id,
        "container_move_in_flight",
        action,
    )
}

#[cfg(test)]
pub(crate) fn remote_mode_status_json(
    state: &WasmEngineState,
    effects: &[HostEffect],
    workflow: Option<&Value>,
) -> Value {
    let status = state.sync.as_ref().map_or(Value::Null, |rt| {
        rt.status_json_with_workflow(effects, workflow)
    });
    serde_json::json!({ "mode": "remote", "syncStatus": status })
}

#[inline(never)]
pub(crate) fn delete_container_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    container_id: &str,
    required_ancestor_id: Option<String>,
) -> Result<DeleteContainerOutcome, (&'static str, String)> {
    let container = {
        let mut storage = HostStoragePort::new(host);
        get_container(&mut storage, container_id)
            .map_err(crate::cmd_errors::repo_err)?
            .ok_or_else(|| ("not_found", format!("container '{container_id}' not found")))?
    };
    if container.server_created_at.is_none() {
        ensure_container_intents_idle(state, container_id, "delete")?;
        let mut storage = HostStoragePort::new(host);
        let out = delete_local_only_container(&mut storage, container_id)
            .map_err(|e| crate::cmd_errors::tagged_err("invalid_input", e))?;
        state.primary_doc_cache.clear();
        if let Some(ref mut rt) = state.sync {
            let mut ids = StringSet::new();
            ids.insert(container_id.to_owned());
            rt.engine.drop_container_lanes(&ids);
        }
        return Ok(DeleteContainerOutcome::Local {
            container_id: out.container_id,
        });
    }
    {
        let mut storage = HostStoragePort::new(host);
        let _ = ensure_container_locally_empty(&mut storage, container_id)
            .map_err(|e| crate::cmd_errors::tagged_err("invalid_input", e))?;
    }
    let now_ms = host.now_ms();
    let (effects, workflow) = start_delete_purge_tape_raw(
        host,
        state,
        ContainerDeletePurgeSpec::Delete {
            container_id: container_id.to_owned(),
            required_ancestor_id,
        },
        "deleteContainer",
        now_ms,
    )?;
    Ok(DeleteContainerOutcome::Remote { effects, workflow })
}

/// Starts a deletion, or its next run if `continuation` is what the last one left.
pub(crate) fn purge_or_empty_trash_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    root_id: &str,
    keep_root: bool,
    continuation: Option<&str>,
) -> Result<PurgeContainerOutcome, (&'static str, String)> {
    let selection = if let Some(left) = continuation {
        PurgeSelection::resume(left, root_id, keep_root).map(Some)
    } else {
        selection_for_remote_purge(&mut HostStoragePort::new(host), root_id, keep_root)
    }
    .map_err(|e| crate::cmd_errors::tagged_err("invalid_input", e))?;
    let Some(selection) = selection else {
        let to_delete_ids: Vec<String> = {
            let mut storage = HostStoragePort::new(host);
            tearleads_engine::sync::mutations::collect_subtree_containers_leaf_first(
                &mut storage,
                root_id,
                keep_root,
            )
            .map_err(|e| crate::cmd_errors::tagged_err("invalid_input", e))?
            .1
            .into_iter()
            .map(|c| c.id)
            .collect()
        };
        for cid in &to_delete_ids {
            ensure_container_intents_idle(state, cid, "purge")?;
        }
        let mut storage = HostStoragePort::new(host);
        let out = purge_container_tree_local(&mut storage, root_id, keep_root)
            .map_err(|e| crate::cmd_errors::tagged_err("invalid_input", e))?;
        state.primary_doc_cache.clear();
        if let Some(ref mut rt) = state.sync {
            let ids = tearleads_core::canonical::StringSet::from_iter(
                out.deleted_container_ids.iter().cloned(),
            );
            rt.engine.drop_container_lanes(&ids);
        }
        return Ok(PurgeContainerOutcome::Local(out));
    };
    let now_ms = host.now_ms();
    let spec = ContainerDeletePurgeSpec::PurgeTree(Box::new(PurgeRun::new(selection)));
    let (effects, workflow) =
        start_delete_purge_tape_raw(host, state, spec, "purge/emptyTrash", now_ms)?;
    Ok(PurgeContainerOutcome::Remote { effects, workflow })
}
