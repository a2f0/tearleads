//! Container KEK / document DEK recovery and verified container projection
//! checkpointing for [`super::executor::DefaultSyncLaneExecutor`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use super::SyncError;
use super::attachments::{AttachmentAccessMaterial, BlobContentKeyTargetRef};
use super::crypto_dek::{
    derive_document_content_key_commitment, open_document_dek_keyring,
    unwrap_document_dek_from_targets,
};
use super::crypto_kek::compute_container_kek_material_id;
use super::document_stale_heal_seal::{
    build_authorizing_path_refs, collect_authorizing_manifest_hashes, extract_doc_org_id,
};
use super::document_stale_heal_support::{
    collect_document_container_keks, req_field, resolve_verified_wrap_targets,
    verified_link_set_manifest_hash,
};
use super::document_sync_types::DocumentSyncUpdateWire;
use super::executor::{DefaultSyncLaneExecutor, VerifiedContainerProjection};
use super::executor_trust::fetch_and_verify_container_projection;
use super::http::SyncHttpClient;
use super::mutations::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use super::projections::{
    fetch_container_kek_log, fetch_document_dek_log, recover_container_kek_epochs,
    recover_document_dek_epochs,
};
use super::projections_citations::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use super::projections_logs::RecoveredDocumentDeks;

/// Fetches, verifies, checkpoints, and unwraps KEKs for `container_id`.
#[allow(clippy::too_many_arguments)]
pub(super) fn verify_and_unwrap_container_impl<S, H, K, C>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    held_citations: &mut HeldProjectionCitations,
    container_id: &str,
    recover_history_from_log: bool,
    now_iso: &str,
) -> Result<VerifiedContainerProjection, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let projection = fetch_and_verify_container_projection(
        exec,
        storage,
        client,
        held_citations,
        container_id,
        now_iso,
    )?;
    let caller = exec.caller_keys().clone();
    let leaf_kek = unwrap_and_cache_container_keks(
        client,
        crypto,
        &projection,
        &caller,
        exec.known_container_keks_mut(),
        recover_history_from_log,
    )?;
    persist_verified_container_path_checkpoints(storage, &projection, now_iso)?;
    let leaf_m = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .ok_or_else(|| SyncError::Protocol("verified projection missing leaf".to_owned()))?;
    let leaf_k = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .ok_or_else(|| SyncError::Protocol("verified projection missing leaf KEK".to_owned()))?;
    let leaf_manifest_hash = req_field(leaf_m, "manifestHash", "leaf manifest")?.to_owned();
    let leaf_key_epoch_id = req_field(leaf_k, "containerKeyEpochId", "leaf KEK")?.to_owned();
    Ok(VerifiedContainerProjection {
        projection,
        leaf_kek,
        leaf_key_epoch_id,
        leaf_manifest_hash,
    })
}

/// Unwraps container KEKs along a verified `ContainerWriterProjection` and
/// optionally recovers older epochs via `/containers/{id}/kek-log`.
pub(super) fn unwrap_and_cache_container_keks<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
    recover_history_from_log: bool,
) -> Result<Zeroizing<[u8; 32]>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let unwrapped =
        unwrap_container_kek_path_for_mutation(crypto, projection, caller_keys, known_keks)?;
    for (k, v) in unwrapped {
        let _ = known_keks.insert(k, v);
    }
    let keks_arr = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("container projection missing containerKeks".to_owned())
        })?;
    let leaf_kek_level = keks_arr
        .last()
        .ok_or_else(|| SyncError::Protocol("container projection missing leaf KEK".to_owned()))?;
    let cid = req_field(leaf_kek_level, "containerId", "leaf containerKek")?;
    let leaf_ep_id = req_field(leaf_kek_level, "containerKeyEpochId", "leaf containerKek")?;
    let leaf_ep_u64 = leaf_kek_level
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::Protocol("leaf containerKek missing containerKeyEpoch".to_owned())
        })?;
    let leaf_ep = u32::try_from(leaf_ep_u64)
        .map_err(|_| SyncError::Protocol("containerKeyEpoch exceeds u32".to_owned()))?;
    let leaf_kek = known_keks.get(leaf_ep_id).cloned().ok_or_else(|| {
        SyncError::Crypto(format!("failed to unwrap leaf KEK for container {cid}"))
    })?;

    if recover_history_from_log && leaf_ep > 1 {
        let mut parent_keks: BTreeMap<String, (String, Zeroizing<[u8; 32]>)> = BTreeMap::new();
        for anc in keks_arr.iter().take(keks_arr.len().saturating_sub(1)) {
            if let (Some(anc_cid), Some(anc_ep_id)) = (
                anc.get("containerId").and_then(Value::as_str),
                anc.get("containerKeyEpochId").and_then(Value::as_str),
            ) && let Some(anc_kek) = known_keks.get(anc_ep_id)
            {
                let _ =
                    parent_keks.insert(anc_ep_id.to_owned(), (anc_cid.to_owned(), anc_kek.clone()));
            }
        }
        let log_epochs = fetch_container_kek_log(client, cid, None, Some(leaf_ep))?;
        let recovered = recover_container_kek_epochs(
            crypto,
            cid,
            leaf_ep,
            leaf_ep_id,
            &leaf_kek,
            leaf_kek_level.get("keyring"),
            &log_epochs,
            &parent_keks,
        )?;
        for (ep, kek) in recovered.by_epoch {
            let ep_id = compute_container_kek_material_id(cid, ep, &kek)?;
            let _ = known_keks.insert(ep_id, kek);
        }
    }
    Ok(leaf_kek)
}

/// Recovers all document DEKs required to decrypt `updates` (plus current epoch)
/// from the verified `doc_projection` and, when historical epochs are needed,
/// via `GET /documents/{id}/dek-log` (with `/containers/{cid}/kek-log` backstop).
#[allow(clippy::too_many_arguments)]
pub(super) fn recover_document_deks_for_pull<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    document_id: &str,
    doc_projection: &Value,
    updates: &[DocumentSyncUpdateWire],
    caller_keys: &CallerUnwrapKeys,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<RecoveredDocumentDeks, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let collected =
        collect_document_container_keks(crypto, doc_projection, caller_keys, known_keks)?;
    for (k, v) in &collected {
        let _ = known_keks.insert(k.clone(), v.clone());
    }
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::Protocol("doc projection missing contentKeyBundle".to_owned()))?;
    let current_epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::Protocol("bundle missing contentKeyEpoch".to_owned()))?,
    )
    .map_err(|_| SyncError::Protocol("contentKeyEpoch exceeds u32".to_owned()))?;
    let current_comm = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;

    let mut current_dek = unwrap_document_dek_from_targets(
        document_id,
        current_epoch,
        current_comm,
        bundle.get("targets").and_then(Value::as_array),
        known_keks,
    )?;
    if current_dek.is_none() {
        let log_err = hydrate_authorizing_container_kek_logs(
            client,
            crypto,
            doc_projection,
            caller_keys,
            known_keks,
        )
        .err();
        current_dek = unwrap_document_dek_from_targets(
            document_id,
            current_epoch,
            current_comm,
            bundle.get("targets").and_then(Value::as_array),
            known_keks,
        )?;
        if current_dek.is_none()
            && let Some(err) = log_err
        {
            return Err(err);
        }
    }
    let current_dek = current_dek.ok_or_else(|| {
        SyncError::Crypto(format!(
            "unable to unwrap document {document_id} epoch {current_epoch} DEK"
        ))
    })?;

    let mut by_epoch = BTreeMap::new();
    let _ = by_epoch.insert(current_epoch, current_dek.clone());
    open_bundle_sealed_dek_keyring(
        crypto,
        document_id,
        bundle,
        current_epoch,
        current_comm,
        &current_dek,
        &mut by_epoch,
    )?;

    if updates
        .iter()
        .any(|u| !by_epoch.contains_key(&u.access_epoch))
    {
        let log_err = hydrate_authorizing_container_kek_logs(
            client,
            crypto,
            doc_projection,
            caller_keys,
            known_keks,
        )
        .err();
        let log_epochs = fetch_document_dek_log(client, document_id, None, Some(current_epoch))?;
        return recover_document_dek_epochs(
            crypto,
            document_id,
            current_epoch,
            &current_dek,
            current_comm,
            bundle.get("sealedKeyring"),
            &log_epochs,
            known_keks,
        )
        .map_err(|dek_err| match log_err {
            Some(kek_err) => SyncError::Crypto(format!(
                "{dek_err} (while container KEK-log hydration also failed: {kek_err})"
            )),
            None => dek_err,
        });
    }
    Ok(RecoveredDocumentDeks { by_epoch })
}

fn open_bundle_sealed_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    bundle: &Value,
    current_epoch: u32,
    current_comm: &str,
    current_dek: &[u8; 32],
    by_epoch: &mut BTreeMap<u32, Zeroizing<[u8; 32]>>,
) -> Result<(), SyncError> {
    if current_epoch > 1
        && let Some(kr) = bundle.get("sealedKeyring").filter(|v| !v.is_null())
        && let (Some(iv), Some(sealed)) = (
            kr.get("iv").and_then(Value::as_str),
            kr.get("sealed").and_then(Value::as_str),
        )
    {
        let opened = open_document_dek_keyring(
            crypto,
            document_id,
            current_epoch,
            current_comm,
            iv,
            sealed,
            current_dek,
        )?;
        for entry in opened {
            let expected = derive_document_content_key_commitment(
                document_id,
                entry.content_key_epoch,
                &entry.key_material,
            )?;
            if expected != entry.content_key_commitment {
                return Err(SyncError::Crypto(
                    "document DEK keyring commitment mismatch".to_owned(),
                ));
            }
            let _ = by_epoch.insert(entry.content_key_epoch, entry.key_material);
        }
    }
    Ok(())
}

fn hydrate_authorizing_container_kek_logs<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    doc_projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<(), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    else {
        return Ok(());
    };
    let mut any_ok = false;
    let mut first_err: Option<SyncError> = None;
    for auth_path in paths {
        match unwrap_and_cache_container_keks(
            client,
            crypto,
            auth_path,
            caller_keys,
            known_keks,
            true,
        ) {
            Ok(_) => any_ok = true,
            Err(err) if first_err.is_none() => first_err = Some(err),
            Err(_) => {}
        }
    }
    if !any_ok && let Some(err) = first_err {
        return Err(err);
    }
    Ok(())
}

fn persist_verified_container_path_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("verified container projection missing non-empty path".to_owned())
        })?;
    let mut checkpoints = Vec::with_capacity(path.len());
    let mut bundle_rows = Vec::with_capacity(path.len());
    for bundle in path {
        let mh = req_field(bundle, "manifestHash", "container path bundle")?;
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::Protocol("container path bundle missing state".to_owned()))?;
        let cid = req_field(state, "containerId", "container path bundle.state")?;
        let org_id = req_field(state, "organizationId", "container path bundle.state")?;
        let epoch = state.get("epoch").and_then(Value::as_i64).ok_or_else(|| {
            SyncError::Protocol("container path bundle.state missing integer epoch".to_owned())
        })?;
        let served = to_served_access_manifest_bundle(bundle)?;
        let digest = compute_access_manifest_bundle_digest(&served)?;
        let raw = serde_json::to_string(&served)
            .map_err(|e| SyncError::Protocol(format!("failed to serialize served bundle: {e}")))?;
        checkpoints.push(AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: org_id.to_owned(),
            object_id: cid.to_owned(),
            epoch,
            manifest_hash: mh.to_owned(),
            updated_at: now_iso.to_owned(),
        });
        bundle_rows.push(VerifiedAccessManifestBundle {
            manifest_hash: mh.to_owned(),
            organization_id: org_id.to_owned(),
            object_kind: "container".to_owned(),
            object_id: cid.to_owned(),
            epoch,
            bundle_json: raw,
            bundle_digest: digest,
            verified_at: now_iso.to_owned(),
        });
    }
    run_in_savepoint(storage, "persist_ctr_proj_cp", |tx| {
        for cp in &checkpoints {
            let _ = advance_access_manifest_checkpoint(tx, cp)?;
        }
        write_verified_manifest_bundles(tx, &bundle_rows, now_iso)?;
        Ok(())
    })?;
    Ok(())
}

/// Builds verified [`AttachmentAccessMaterial`] from a verified `DocumentWriterProjection`.
pub(super) fn build_attachment_access_material(
    doc_projection: &Value,
    document_id: &str,
) -> Result<AttachmentAccessMaterial, SyncError> {
    let organization_id = extract_doc_org_id(doc_projection)?;
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::Protocol("doc projection missing documentManifest".to_owned()))?;
    let doc_state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::Protocol("documentManifest missing state".to_owned()))?;
    let kek_targets = doc_projection.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("doc projection missing documentKekTargets".to_owned())
    })?;
    let document_manifest_hash =
        verified_link_set_manifest_hash(doc_projection, kek_targets)?.to_owned();
    let authorizing_container_path_refs = build_authorizing_path_refs(doc_projection)?;
    let authorizing_container_manifest_hashes =
        collect_authorizing_manifest_hashes(doc_projection)?;
    let verified_targets = resolve_verified_wrap_targets(doc_projection, doc_state, kek_targets)?;

    let mut wrap_targets = Vec::with_capacity(verified_targets.len());
    let mut container_public_keys_by_epoch_id = BTreeMap::new();
    for t in verified_targets {
        let pk_bytes = decode_canonical_base64(&t.key_public_key).ok_or_else(|| {
            SyncError::Crypto(format!(
                "invalid base64 containerKeyPublicKey for container {}",
                t.id
            ))
        })?;
        let _ = container_public_keys_by_epoch_id.insert(t.key_epoch_id.clone(), pk_bytes);
        wrap_targets.push(BlobContentKeyTargetRef {
            binding_id: String::new(),
            document_id: document_id.to_owned(),
            container_id: t.id,
            container_manifest_hash: t.manifest_hash,
            container_key_epoch_id: t.key_epoch_id,
            container_key_epoch: t.key_epoch,
        });
    }
    Ok(AttachmentAccessMaterial {
        organization_id,
        document_manifest_hash,
        authorizing_container_path_refs,
        authorizing_container_manifest_hashes,
        wrap_targets,
        container_public_keys_by_epoch_id,
    })
}
