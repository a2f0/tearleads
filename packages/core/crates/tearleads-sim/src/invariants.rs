//! TLA+ safety invariant oracle verified directly against live encrypted SQLite
//! state, reconstructed Loro documents, production [`SyncEngine`] state, and
//! simulated server audit telemetry.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, list_document_container_links,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::ws_codec::MAX_WS_KNOWN_CONTAINERS;

use crate::device::SimDevice;
use crate::error::SimError;
use crate::server_types::SimServer;

/// Ground-truth cluster expectations tracked alongside the simulation for
/// continuous invariant assertion.
#[derive(Debug, Default)]
pub struct InvariantExpectations {
    /// Active document IDs created in this cluster.
    pub document_ids: Vec<String>,
    /// Text tokens authored per document that MUST NOT be lost once accepted (`doc_id -> tokens`).
    pub accepted_tokens_by_doc: BTreeMap<String, Vec<String>>,
    /// Per-device terminally purged document IDs (`device_id -> purged_doc_ids`).
    pub purged_docs_by_device: BTreeMap<String, BTreeSet<String>>,
    /// Per-device quarantined container IDs (`device_id -> quarantined_container_ids`).
    pub quarantined_containers_by_device: BTreeMap<String, BTreeSet<String>>,
    /// Devices that have NOT yet called `on_local_tree_hydrated` since startup/restart.
    pub unhydrated_devices: BTreeSet<String>,
}

/// Checks every safety invariant against the live cluster state.
///
/// # Errors
/// Returns [`SimError::InvariantViolation`] if any TLA+ safety invariant is broken.
pub fn assert_all_invariants(
    server: &SimServer,
    devices: &mut [SimDevice],
    exp: &InvariantExpectations,
) -> Result<(), SimError> {
    assert_clean_audit(server)?;
    for dev in devices.iter_mut() {
        assert_session_actor_isolation(dev)?;
        assert_terminal_purge_irreversibility(dev, exp)?;
        assert_container_quarantine_fence(dev, exp)?;
        assert_attachment_content_identity(dev, exp)?;
        assert_realtime_frame_invariants(server, dev, exp)?;
    }
    Ok(())
}

/// Checks full multi-device convergence after quiescing the cluster:
/// identical reconstructed Loro text, zero leftover queued local edits,
/// presence of all accepted tokens, and identical attachment plaintext SHA-256.
///
/// # Errors
/// Returns [`SimError::InvariantViolation`] on divergence or lost updates.
pub fn assert_cluster_converged(
    server: &SimServer,
    devices: &mut [SimDevice],
    exp: &InvariantExpectations,
) -> Result<(), SimError> {
    assert_all_invariants(server, devices, exp)?;

    for doc_id in &exp.document_ids {
        let mut expected_text: Option<(String, String)> = None;
        for dev in devices.iter_mut() {
            if is_doc_purged_on(exp, &dev.device_id, doc_id) {
                continue;
            }
            if server.faults.partitioned_devices.contains(&dev.device_id) {
                continue;
            }
            let queued = list_queued_history_updates(&mut dev.db, "notes", doc_id)?;
            if !queued.is_empty() {
                return violated(
                    "quiesced_queue_empty",
                    format!(
                        "device {} still has {} queued updates on {doc_id}",
                        dev.device_id,
                        queued.len()
                    ),
                );
            }
            let text = dev.read_reconstructed_text(doc_id)?;
            if let Some(tokens) = exp.accepted_tokens_by_doc.get(doc_id) {
                for tok in tokens {
                    if !text.contains(tok.as_str()) {
                        return violated(
                            "no_lost_accepted_edits",
                            format!(
                                "device {} missing accepted token {tok:?} in {doc_id}: {text:?} (srv_updates={}, syncs={}, attn={:?}, last_err={:?}, voids={:?})",
                                dev.device_id,
                                server.documents.get(doc_id).map_or(0, |d| d.updates.len()),
                                dev.executor.document_syncs_run,
                                dev.engine.primary_attention_code(),
                                dev.executor.last_lane_error,
                                dev.executor.observed_voided_ids,
                            ),
                        );
                    }
                }
            }
            match &expected_text {
                None => expected_text = Some((dev.device_id.clone(), text)),
                Some((ref_dev, ref_text)) if ref_text != &text => {
                    return violated(
                        "crdt_convergence",
                        format!(
                            "doc {doc_id} diverged: {ref_dev}={ref_text:?} vs {}={text:?}",
                            dev.device_id
                        ),
                    );
                }
                Some(_) => {}
            }
        }
    }
    Ok(())
}

/// Reports that the state breaks `invariant`.
fn violated(invariant: &'static str, detail: String) -> Result<(), SimError> {
    Err(SimError::InvariantViolation { invariant, detail })
}

/// Nothing that the server counts as a violation has happened.
pub(crate) fn assert_clean_audit(server: &SimServer) -> Result<(), SimError> {
    if !server.audit.malformed_requests.is_empty() {
        let paths = &server.audit.malformed_requests;
        return violated("requests_are_whole", format!("the API refuses {paths:?}"));
    }
    for (invariant, count, what) in [
        (
            "r2_zero_bearer_leaks",
            server.audit.r2_bearer_leaks,
            "Authorization headers leaked to R2 presigned URLs",
        ),
        (
            "paused_org_fail_closed",
            server.audit.paused_org_http_violations,
            "HTTP requests to paused/unreadable organizations",
        ),
    ] {
        if count > 0 {
            return violated(invariant, format!("observed {count} {what}"));
        }
    }
    Ok(())
}

fn assert_session_actor_isolation(dev: &SimDevice) -> Result<(), SimError> {
    if dev.engine.lifecycle() == SyncEngineLifecycle::LoggedOut && dev.engine.session().is_some() {
        return violated(
            "session_actor_isolation",
            format!("device {} is LoggedOut but retains session", dev.device_id),
        );
    }
    if let Some(sess) = dev.engine.session()
        && (sess.user_id != dev.user_id || sess.user_id != dev.engine.config().user_id)
    {
        return violated(
            "session_actor_isolation",
            format!(
                "device {} session user {:?} != pinned {:?}",
                dev.device_id, sess.user_id, dev.user_id
            ),
        );
    }
    Ok(())
}

fn assert_terminal_purge_irreversibility(
    dev: &mut SimDevice,
    exp: &InvariantExpectations,
) -> Result<(), SimError> {
    let Some(purged) = exp.purged_docs_by_device.get(&dev.device_id) else {
        return Ok(());
    };
    for doc_id in purged {
        if get_document_purge_checkpoint(&mut dev.db, doc_id)?.is_none() {
            return violated(
                "terminal_purge_irreversibility",
                format!("device {} lost purge tombstone for {doc_id}", dev.device_id),
            );
        }
        if let Some(doc_row) = get_document(&mut dev.db, "notes", doc_id)?
            && !matches!(
                doc_row.sync_failure,
                DocumentSyncFailure::RemotelyPurged { .. }
            )
        {
            return violated(
                "terminal_purge_irreversibility",
                format!(
                    "device {} resurrected purged document {doc_id} (sync_failure={:?})",
                    dev.device_id, doc_row.sync_failure
                ),
            );
        }
        let links = list_document_container_links(&mut dev.db, doc_id)?;
        if !links.is_empty() {
            return violated(
                "terminal_purge_irreversibility",
                format!(
                    "device {} retained/resurrected container links for purged document {doc_id}",
                    dev.device_id
                ),
            );
        }
    }
    Ok(())
}

fn assert_container_quarantine_fence(
    dev: &mut SimDevice,
    exp: &InvariantExpectations,
) -> Result<(), SimError> {
    let Some(quarantined) = exp.quarantined_containers_by_device.get(&dev.device_id) else {
        return Ok(());
    };
    for cid in quarantined {
        if get_container_tombstone(&mut dev.db, cid)?.is_none() {
            return violated(
                "container_quarantine_fence",
                format!("device {} dropped tombstone for {cid}", dev.device_id),
            );
        }
        if get_container(&mut dev.db, cid)?.is_some() {
            return violated(
                "container_quarantine_fence",
                format!(
                    "device {} resurrected quarantined container {cid}",
                    dev.device_id
                ),
            );
        }
    }
    Ok(())
}

fn assert_attachment_content_identity(
    dev: &mut SimDevice,
    exp: &InvariantExpectations,
) -> Result<(), SimError> {
    for doc_id in &exp.document_ids {
        let rows = list_attachment_blob_projections(&mut dev.db, doc_id)?;
        for row in rows {
            if let Some(bytes) = dev
                .blob_store
                .read_blob(&row.storage_key)
                .map_err(|e| SimError::Internal(format!("read_blob failed: {e}")))?
            {
                let actual_sha = hex_lower(&sha256_bytes(&bytes));
                if actual_sha != row.content_sha256 {
                    return violated(
                        "attachment_content_identity",
                        format!(
                            "device {} slot {} sha mismatch: blob={actual_sha} row={}",
                            dev.device_id, row.slot_id, row.content_sha256
                        ),
                    );
                }
                if let Some(intent) = dev
                    .executor
                    .attachment_intents
                    .get(doc_id)
                    .and_then(|slots| slots.iter().find(|s| s.slot_id == row.slot_id))
                    && intent.content_sha256 != actual_sha
                {
                    return violated(
                        "attachment_content_identity",
                        format!(
                            "device {} slot {} disagrees with declared intent sha",
                            dev.device_id, row.slot_id
                        ),
                    );
                }
            }
        }
    }
    Ok(())
}

fn assert_realtime_frame_invariants(
    server: &SimServer,
    dev: &SimDevice,
    exp: &InvariantExpectations,
) -> Result<(), SimError> {
    let Some(ws) = server.ws_sessions.get(&dev.device_id) else {
        return Ok(());
    };
    let mut saw_initial_decl = false;
    let mut declared: BTreeSet<String> = BTreeSet::new();
    for raw in &ws.observed_client_frames {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
            return violated(
                "realtime_valid_json",
                format!("device {} emitted invalid WS JSON frame", dev.device_id),
            );
        };
        let frame_type = val.get("type").and_then(serde_json::Value::as_str);
        let is_container_decl = matches!(
            frame_type,
            Some("known_containers" | "known_containers.add" | "known_containers.remove")
        );
        if is_container_decl && exp.unhydrated_devices.contains(&dev.device_id) {
            return violated(
                "realtime_awaiting_tree_barrier",
                format!(
                    "device {} emitted {frame_type:?} before local tree hydration",
                    dev.device_id
                ),
            );
        }
        if !is_container_decl {
            continue;
        }
        let ids: Vec<&str> = val
            .get("containerIds")
            .and_then(serde_json::Value::as_array)
            .map(|a| a.iter().filter_map(serde_json::Value::as_str).collect())
            .unwrap_or_default();
        let unique: BTreeSet<&str> = ids.iter().copied().collect();
        if unique.len() != ids.len() {
            return violated(
                "realtime_unique_container_ids",
                format!(
                    "device {} emitted duplicate containerIds in {frame_type:?}",
                    dev.device_id
                ),
            );
        }
        match frame_type {
            Some("known_containers") => {
                saw_initial_decl = true;
                declared = unique.into_iter().map(str::to_owned).collect();
            }
            Some("known_containers.add") => {
                if !saw_initial_decl {
                    return violated(
                        "realtime_initial_declaration_first",
                        format!(
                            "device {} sent known_containers.add before known_containers",
                            dev.device_id
                        ),
                    );
                }
                declared.extend(unique.into_iter().map(str::to_owned));
            }
            Some("known_containers.remove") => {
                if !saw_initial_decl {
                    return violated(
                        "realtime_initial_declaration_first",
                        format!(
                            "device {} sent known_containers.remove before known_containers",
                            dev.device_id
                        ),
                    );
                }
                for id in unique {
                    declared.remove(id);
                }
            }
            _ => {}
        }
        if declared.len() > MAX_WS_KNOWN_CONTAINERS {
            return violated(
                "realtime_remove_before_add",
                format!(
                    "device {} exceeded MAX_WS_KNOWN_CONTAINERS ({} > {MAX_WS_KNOWN_CONTAINERS})",
                    dev.device_id,
                    declared.len()
                ),
            );
        }
    }
    Ok(())
}

fn is_doc_purged_on(exp: &InvariantExpectations, device_id: &str, doc_id: &str) -> bool {
    exp.purged_docs_by_device
        .get(device_id)
        .is_some_and(|set| set.contains(doc_id))
}
