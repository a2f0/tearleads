//! Document purge submission/verification, peer-refusal rebase/relay recovery,
//! and frontier/metadata helpers for [`super::executor::DefaultSyncLaneExecutor`].

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    get_history_checkpoint, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::run_in_savepoint;

use crate::crdt::{encode_base64, encode_version_vector, export_full_history_snapshot};

use super::SyncError;
use super::document_pull::read_sendable_processed_cursor;
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_stale_heal_support::{req_field, verified_link_set_manifest_hash};
use super::document_sync_types::WriterKeyIdentity;
use super::document_sync_wire::{DocumentPeerFrontier, DocumentPullFrontier};
use super::document_write::random_uuid_v4;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::extract_verified_container_path_json;
use super::executor_trust::fetch_and_verify_document_projection;
use super::http::SyncHttpClient;
use super::mutations::author::build_referenced_principal_policies_json;
use super::mutations::author::{AccessEventSignInput, sign_access_event};
use super::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
};
use super::projections_citations::HeldProjectionCitations;
use super::purge::{
    CommittedDocumentPurge, fetch_document_purge_proof, submit_document_purge,
    verify_and_commit_document_purge_proof,
};
use super::tail_settlement::reconstruct_document_from_storage;

/// Builds the current [`DocumentPullFrontier`] and optional sendable cursor.
pub(super) fn build_current_frontier<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    peer_id: u64,
) -> Result<(DocumentPullFrontier, Option<String>), SyncError> {
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, peer_id)?;
    let local_vv = if recon.doc.oplog_vv().is_empty() {
        None
    } else {
        Some(encode_version_vector(&recon.doc))
    };
    let sent_cursor = match local_vv.as_deref() {
        Some(vv) => read_sendable_processed_cursor(storage, app_kind, local_id, document_id, vv)?,
        None => None,
    };
    let kek_targets = doc_projection.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("doc projection missing documentKekTargets".to_owned())
    })?;
    let expected_ls = verified_link_set_manifest_hash(doc_projection, kek_targets)?.to_owned();
    let expected_th =
        req_field(kek_targets, "documentKeyTargetHash", "documentKekTargets")?.to_owned();
    let content_key_epoch = read_bundle_epoch(doc_projection)?;
    let min_lsn = get_document(storage, app_kind, local_id)?.and_then(|d| d.last_commit_lsn);
    Ok((
        DocumentPullFrontier {
            document_id: document_id.to_owned(),
            content_key_epoch,
            expected_link_set_manifest_hash: expected_ls,
            expected_target_hash: expected_th,
            local_version_vector: local_vv,
            max_page_updates: None,
            min_lsn,
            processed_through_update_id: sent_cursor.clone(),
            pull_cursor: None,
        },
        sent_cursor,
    ))
}

/// Reads the positive `contentKeyEpoch` from a verified `DocumentWriterProjection`.
pub(super) fn read_bundle_epoch(doc_projection: &Value) -> Result<u32, SyncError> {
    let ep_u64 = doc_projection
        .get("contentKeyBundle")
        .and_then(|b| b.get("contentKeyEpoch"))
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::Protocol(
                "doc projection contentKeyBundle missing contentKeyEpoch".to_owned(),
            )
        })?;
    u32::try_from(ep_u64).map_err(|_| SyncError::Protocol("contentKeyEpoch exceeds u32".to_owned()))
}

/// Persists updated verified `access_epoch`, `access_state_hash`, and container links.
pub(super) fn sync_document_access_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let epoch = i64::from(read_bundle_epoch(doc_projection)?);
    let doc_mh = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let linked: Vec<String> = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if let Some(mut row) = get_document(storage, app_kind, local_id)? {
        row.access_epoch = epoch;
        row.access_state_hash = doc_mh;
        now_iso.clone_into(&mut row.updated_at);
        let _ = upsert_document(storage, &row)?;
    }
    if !linked.is_empty() {
        let linked_refs: Vec<&str> = linked.iter().map(String::as_str).collect();
        replace_document_container_links(storage, document_id, &linked_refs, now_iso)?;
    }
    Ok(())
}

/// Runs [`plan_peer_refusal_recovery`] with a CSPRNG-sampled unused Loro peer ID
/// and atomically commits either a `Rebase` or `Relay` recovery into SQLite.
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_peer_refusal_recovery<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    peer_id: &mut u64,
    app_kind: &str,
    local_id: &str,
    kind: PeerRefusalKind,
    frontiers: &[DocumentPeerFrontier],
    now_iso: &str,
) -> Result<bool, SyncError> {
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, *peer_id)?;
    let Some(mut doc_row) = get_document(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    let queued_bounds: Vec<QueuedRangeBounds> = queued
        .iter()
        .filter_map(|row| match &row.state {
            HistoryUpdateState::QueuedLocal {
                partial: Some(p), ..
            }
            | HistoryUpdateState::Outbox {
                partial: Some(p), ..
            } => Some(QueuedRangeBounds {
                partial_start_version_vector: p.start_version_vector.clone(),
                partial_end_version_vector: p.end_version_vector.clone(),
            }),
            _ => None,
        })
        .collect();
    let new_peer = random_fresh_peer_id(rng, &recon.doc, *peer_id)?;
    let plan = plan_peer_refusal_recovery(
        &recon.doc,
        new_peer,
        kind,
        frontiers,
        doc_row.committed_version.as_deref(),
        &[doc_row.pending_base_version.as_deref()],
        &queued_bounds,
    )?;
    match plan {
        PeerRefusalRecovery::Rebase {
            committed_version,
            fork,
            update_bytes,
        } => {
            *peer_id = new_peer;
            let snap = export_full_history_snapshot(&fork)?;
            let end_vv = encode_version_vector(&fork);
            let prev_rev = get_history_checkpoint(storage, app_kind, local_id)?.map(|c| c.revision);
            let new_rev = random_uuid_v4(rng)?;
            let outbox_uid = random_uuid_v4(rng)?;
            run_in_savepoint(storage, "exec_peer_rebase", |tx| {
                let saved = save_history_checkpoint_cas(
                    tx,
                    &DocumentHistoryCheckpoint {
                        app_kind: app_kind.to_owned(),
                        local_id: local_id.to_owned(),
                        snapshot: encode_base64(&snap),
                        end_version_vector: end_vv.clone(),
                        revision: new_rev.clone(),
                        updated_at: now_iso.to_owned(),
                    },
                    prev_rev.as_deref(),
                )?;
                if !saved {
                    return Ok(());
                }
                clear_document_history_rows(tx, app_kind, local_id)?;
                append_outbox_row(tx, app_kind, local_id, &outbox_uid, &update_bytes, now_iso)?;
                doc_row.committed_version = Some(committed_version.clone());
                doc_row.snapshot_end_version = end_vv;
                now_iso.clone_into(&mut doc_row.updated_at);
                let _ = upsert_document(tx, &doc_row)?;
                Ok(())
            })?;
            Ok(true)
        }
        PeerRefusalRecovery::Relay {
            committed_version,
            update_bytes,
        } => {
            let outbox_uid = random_uuid_v4(rng)?;
            run_in_savepoint(storage, "exec_peer_relay", |tx| {
                let _ = tx.exec(&SqlQuery {
                    sql: r#"DELETE FROM "document_history_updates"
                       WHERE app_kind = ?1 AND local_id = ?2 AND update_id IS NOT NULL"#
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(app_kind.to_owned()),
                        SqlValue::Text(local_id.to_owned()),
                    ],
                })?;
                append_outbox_row(tx, app_kind, local_id, &outbox_uid, &update_bytes, now_iso)?;
                doc_row.committed_version = Some(committed_version.clone());
                now_iso.clone_into(&mut doc_row.updated_at);
                let _ = upsert_document(tx, &doc_row)?;
                Ok(())
            })?;
            Ok(true)
        }
        PeerRefusalRecovery::NothingToCut | PeerRefusalRecovery::NothingToRelay => Ok(false),
    }
}

/// Signs and submits `POST /documents/{id}/purge`, then verifies and commits the
/// returned terminal purge proof locally.
#[allow(clippy::too_many_arguments)]
pub(super) fn submit_and_commit_document_purge<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<CommittedDocumentPurge, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let doc_projection = fetch_and_verify_document_projection(
        exec,
        storage,
        client,
        held_citations,
        document_id,
        now_iso,
    )?;
    let (org_id, cid, doc_mh, auth_hashes, path_refs) = extract_purge_plan_inputs(&doc_projection)?;
    let ctr_mh = auth_hashes
        .last()
        .ok_or_else(|| SyncError::Protocol("empty authorizing path for purge".to_owned()))?;
    let body = json!({
        "authorizingContainerManifestHashes": auth_hashes,
        "containerId": cid,
        "containerManifestHash": ctr_mh,
        "documentManifestHash": doc_mh,
        "eventType": "document.purge",
    });
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: &org_id,
            event_type: "document.purge",
            previous_manifest_hash: Some(&doc_mh),
            dependency_manifest_hashes: &auth_hashes,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        exec.author(),
    )?;
    let req_body = json!({
        "authorizingContainerPathRefs": path_refs,
        "body": body,
        "event": signed.event,
    });
    let proof = submit_document_purge(client, document_id, &req_body)?;
    let verified_path = extract_verified_container_path_json(&doc_projection)?;
    let policies = build_referenced_principal_policies_json(exec.group_policies());
    verify_and_commit_document_purge_proof(
        storage,
        &proof,
        document_id,
        &org_id,
        &exec.author().signer_public_key,
        &verified_path,
        Some(&policies),
        None,
        app_kind,
        now_iso,
    )
}

#[allow(clippy::type_complexity)]
fn extract_purge_plan_inputs(
    doc_projection: &Value,
) -> Result<(String, String, String, Vec<String>, Vec<Value>), SyncError> {
    let org_id = extract_doc_org_id(doc_projection)?;
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::Protocol("doc projection missing documentManifest".to_owned()))?;
    let doc_mh = req_field(doc_manifest, "manifestHash", "documentManifest")?.to_owned();
    let linked = doc_manifest
        .get("state")
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .filter(|a| a.len() == 1)
        .ok_or_else(|| {
            SyncError::Protocol("document purge requires exactly one linked container".to_owned())
        })?;
    let cid = linked
        .first()
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Protocol("invalid linked container id".to_owned()))?
        .to_owned();
    let auth_path_arr = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find(|p| {
                p.get("path")
                    .and_then(Value::as_array)
                    .and_then(|nodes| nodes.last())
                    .and_then(|leaf| leaf.get("state"))
                    .and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str)
                    == Some(cid.as_str())
            })
        })
        .and_then(|p| p.get("path"))
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("document purge authorizing path unavailable".to_owned())
        })?;
    let mut auth_hashes = Vec::with_capacity(auth_path_arr.len());
    let mut path_refs = Vec::with_capacity(auth_path_arr.len());
    for node in auth_path_arr {
        let mh = req_field(node, "manifestHash", "purge auth path bundle")?;
        let node_cid = req_field(
            node.get("state")
                .ok_or_else(|| SyncError::Protocol("node missing state".to_owned()))?,
            "containerId",
            "purge auth path state",
        )?;
        auth_hashes.push(mh.to_owned());
        path_refs.push(json!({ "containerId": node_cid, "manifestHash": mh }));
    }
    Ok((org_id, cid, doc_mh, auth_hashes, path_refs))
}

/// Fetches `GET /documents/{document_id}/purge`, verifies against trusted signers,
/// and commits the terminal purge checkpoint locally.
#[allow(clippy::too_many_arguments)]
pub(super) fn fetch_and_verify_purge_proof_impl<S, H, K>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    app_kind: &str,
    document_id: &str,
    organization_id: &str,
    verified_container_projection: &Value,
    checkpoint_manifest_hash: Option<&str>,
    now_iso: &str,
) -> Result<CommittedDocumentPurge, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let proof = fetch_document_purge_proof(client, document_id, checkpoint_manifest_hash)?;
    let raw_event = proof
        .get("purgeEvent")
        .and_then(|p| p.get("event"))
        .ok_or_else(|| SyncError::Protocol("purge proof missing purgeEvent.event".to_owned()))?;
    let uid = req_field(raw_event, "signerUserId", "purge event")?;
    let did = req_field(raw_event, "signerDeviceId", "purge event")?;
    let fp = req_field(raw_event, "signerKeyFingerprint", "purge event")?;
    let signer_pk = exec
        .signer_public_keys()
        .get(&WriterKeyIdentity::new(uid, did, fp))
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing trusted signer public key for purge signer {uid}/{did}/{fp}"
            ))
        })?;
    let verified_path = extract_verified_container_path_json(verified_container_projection)?;
    let policies = build_referenced_principal_policies_json(exec.group_policies());
    verify_and_commit_document_purge_proof(
        storage,
        &proof,
        document_id,
        organization_id,
        signer_pk,
        &verified_path,
        Some(&policies),
        None,
        app_kind,
        now_iso,
    )
}

fn random_fresh_peer_id<R: RngPort + ?Sized>(
    rng: &mut R,
    doc: &LoroDoc,
    current_peer: u64,
) -> Result<u64, SyncError> {
    let vv = doc.oplog_vv();
    for _ in 0..32_u8 {
        let mut raw = [0_u8; 8];
        rng.fill_bytes(&mut raw)?;
        let candidate = u64::from_le_bytes(raw) & ((1_u64 << 53) - 1);
        if candidate > 0 && candidate != current_peer && !vv.contains_key(&candidate) {
            return Ok(candidate);
        }
    }
    Err(SyncError::Protocol(
        "failed to sample unused Loro peer ID".to_owned(),
    ))
}

fn clear_document_history_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), tearleads_client::repos::RepoError> {
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_history_updates"
           WHERE app_kind = ?1 AND local_id = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    })?;
    Ok(())
}

fn append_outbox_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    outbox_uid: &str,
    update_bytes: &[u8],
    now_iso: &str,
) -> Result<(), tearleads_client::repos::RepoError> {
    append_history_updates(
        tx,
        &[DocumentHistoryUpdate {
            id: format!("outbox:{outbox_uid}"),
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(update_bytes),
            created_at: now_iso.to_owned(),
            state: HistoryUpdateState::Outbox {
                update_id: outbox_uid.to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
}
