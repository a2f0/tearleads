//! Command handlers and tape-driven remote workflow executor for
//! `deleteContainer`, `purgeContainer`, and `emptyTrash`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    PurgeContainerOutcome as EnginePurgeContainerOutcome, delete_container_on_server,
    delete_local_only_container, ensure_container_locally_empty, purge_container_tree_local,
    purge_container_tree_remote, purge_local_document_rows, purge_requires_remote_sync,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::commands_remote::RemoteTapeRawOutput;
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::remote_tape::{MAX_REMOTE_WORKFLOW_STEPS, RemoteTapeSpec, RemoteWorkflowStart};
use crate::session_state::WasmEngineState;
use crate::sync_effects::StepHttpPort;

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
#[derive(Debug, Clone)]
pub(crate) enum ContainerDeletePurgeSpec {
    Delete {
        container_id: String,
        required_ancestor_id: Option<String>,
    },
    Purge {
        container_id: String,
    },
    EmptyTrash {
        trash_container_id: String,
    },
    PurgeDocument {
        local_id: String,
        document_id: String,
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
pub(crate) fn execute_container_delete_purge<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &ContainerDeletePurgeSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let payload = match spec {
        ContainerDeletePurgeSpec::Delete {
            container_id,
            required_ancestor_id,
        } => {
            let out = delete_container_on_server(
                storage,
                client,
                container_id,
                required_ancestor_id.as_deref(),
                now_iso,
            )?;
            json!({
                "mode": "remote",
                "containerId": out.container_id,
                "deleted": true,
                "deletedAt": out.deleted_at,
            })
        }
        ContainerDeletePurgeSpec::Purge { container_id }
        | ContainerDeletePurgeSpec::EmptyTrash {
            trash_container_id: container_id,
        } => {
            let keep_root = matches!(spec, ContainerDeletePurgeSpec::EmptyTrash { .. });
            let exec = require_executor(executor, spec.operation_name())?;
            let out = purge_container_tree_remote(
                exec,
                storage,
                client,
                &PureRustBulkCrypto,
                rng,
                held,
                container_id,
                keep_root,
                MAX_REMOTE_WORKFLOW_STEPS,
                now_iso,
            )?;
            json!({
                "mode": "remote",
                "rootContainerId": out.root_container_id,
                "purgedDocumentCount": out.purged_document_count,
                "unlinkedDocumentCount": out.unlinked_document_count,
                "keptDocumentCount": out.kept_document_count,
                "keptContainerIds": out.kept_container_ids,
                "deletedContainerIds": out.deleted_container_ids,
            })
        }
        ContainerDeletePurgeSpec::PurgeDocument {
            local_id,
            document_id,
        } => {
            let exec = require_executor(executor, spec.operation_name())?;
            // No other operation changes these rows while the workflow runs, so
            // each replay of it reads what the user saw.
            let expected = ExpectedPurgePlacement::document(storage, local_id, document_id)?;
            let outcome = exec.purge_document(
                storage,
                client,
                rng,
                held,
                "documents",
                local_id,
                document_id,
                &expected,
                now_iso,
            )?;
            if let DocumentPurgeOutcome::Purged(committed) = outcome {
                let evicted = tearleads_core::canonical::collect_btree_set([document_id.clone()]);
                exec.evict_document_projections(&evicted);
                purge_local_document_rows(storage, local_id)?;
                json!({
                    "mode": "remote",
                    "documentId": document_id,
                    "purgedAt": committed.purge_checkpoint.updated_at,
                    "reclaimedBlobStorageKeys": committed.reclaimed_blob_storage_keys,
                })
            } else {
                json!({ "mode": "remote", "keptDocumentId": document_id })
            }
        }
    };
    Ok((payload, PURGE_INVALIDATION_SLICES.to_vec()))
}

/// Drops queued sync lanes for containers removed by a remote delete/purge/emptyTrash
/// workflow and marks the primary-document summary cache dirty for `WasmEngineState`.
pub(crate) fn on_remote_container_delete_purge_committed(
    rt: &mut crate::sync_runtime::WasmSyncRuntime,
    payload: &Value,
) {
    let mut ids = BTreeSet::new();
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
        rt.pending_document_syncs
            .retain(|_, (_, doc_id)| doc_id != did);
        rt.pending_attachment_syncs
            .retain(|_, (_, doc_id)| doc_id != did);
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

fn start_delete_purge_tape_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    spec: ContainerDeletePurgeSpec,
    require_creds: bool,
    label: &str,
    now_ms: u64,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let rt = state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            format!("remote {label} requires an initialized authenticated sync runtime"),
        )
    })?;
    if require_creds && rt.executor.is_none() {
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
    crate::commands_container_mutations::ensure_intent_not_in_flight(
        state,
        tearleads_client::repos::intents::LocalIntentLane::ContainerCreate,
        container_id,
        "container_create_in_flight",
        action,
    )?;
    crate::commands_container_mutations::ensure_intent_not_in_flight(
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
    json!({ "mode": "remote", "syncStatus": status })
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
            .map_err(|e| ("invalid_input", e.to_string()))?;
        state.primary_doc_cache.clear();
        if let Some(ref mut rt) = state.sync {
            let mut ids = BTreeSet::new();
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
            .map_err(|e| ("invalid_input", e.to_string()))?;
    }
    let now_ms = host.now_ms();
    let (effects, workflow) = start_delete_purge_tape_raw(
        host,
        state,
        ContainerDeletePurgeSpec::Delete {
            container_id: container_id.to_owned(),
            required_ancestor_id,
        },
        false,
        "deleteContainer",
        now_ms,
    )?;
    Ok(DeleteContainerOutcome::Remote { effects, workflow })
}

pub(crate) fn purge_or_empty_trash_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    root_id: &str,
    keep_root: bool,
) -> Result<PurgeContainerOutcome, (&'static str, String)> {
    let needs_remote = {
        let mut storage = HostStoragePort::new(host);
        purge_requires_remote_sync(&mut storage, root_id, keep_root)
            .map_err(|e| ("invalid_input", e.to_string()))?
    };
    if !needs_remote {
        let to_delete_ids: Vec<String> = {
            let mut storage = HostStoragePort::new(host);
            tearleads_engine::sync::mutations::collect_subtree_containers_leaf_first(
                &mut storage,
                root_id,
                keep_root,
            )
            .map_err(|e| ("invalid_input", e.to_string()))?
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
            .map_err(|e| ("invalid_input", e.to_string()))?;
        state.primary_doc_cache.clear();
        if let Some(ref mut rt) = state.sync {
            let ids = tearleads_core::canonical::collect_btree_set(
                out.deleted_container_ids.iter().cloned(),
            );
            rt.engine.drop_container_lanes(&ids);
        }
        return Ok(PurgeContainerOutcome::Local(out));
    }
    let now_ms = host.now_ms();
    let spec = if keep_root {
        ContainerDeletePurgeSpec::EmptyTrash {
            trash_container_id: root_id.to_owned(),
        }
    } else {
        ContainerDeletePurgeSpec::Purge {
            container_id: root_id.to_owned(),
        }
    };
    let (effects, workflow) =
        start_delete_purge_tape_raw(host, state, spec, true, "purge/emptyTrash", now_ms)?;
    Ok(PurgeContainerOutcome::Remote { effects, workflow })
}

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
            let mut storage = HostStoragePort::new(host);
            purge_local_document_rows(&mut storage, local_id)
                .map_err(crate::cmd_errors::repo_err)?;
            state.primary_doc_cache.clear();
            true
        } else {
            false
        };
        return Ok(PurgeDocumentOutcome::Local {
            deleted,
            document_id: local_id.to_owned(),
            purged_at: format_epoch_ms_iso(now_ms),
        });
    };
    let (effects, workflow) = start_delete_purge_tape_raw(
        host,
        state,
        ContainerDeletePurgeSpec::PurgeDocument {
            local_id: local_id.to_owned(),
            document_id: server_doc_id,
        },
        true,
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
    match purge_document_core(host, state, local_id, requested_doc_id)? {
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
