//! Container KEK / document DEK recovery and verified container projection
//! checkpointing for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::attachments::{AttachmentAccessMaterial, BlobContentKeyTargetRef};
use crate::sync::documents::document_stale_heal_seal::{
    build_authorizing_path_refs, collect_authorizing_manifest_hashes, extract_doc_org_id,
};
use crate::sync::documents::document_stale_heal_support::{
    req_field, resolve_verified_wrap_targets, verified_link_set_manifest_hash,
};
use crate::sync::ids::ContainerId;
use crate::sync::keys::crypto_dek::{
    derive_document_content_key_commitment, open_document_dek_keyring,
};
use crate::sync::keys::crypto_kek::compute_container_kek_material_id;
use crate::sync::mutations::ContainerProjectionWire;
use crate::sync::mutations::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use crate::sync::proj::projections_citations::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::projections::{
    ContainerKekRecoveryInput, fetch_container_kek_log, parse_container_kek_log_epochs,
    parse_optional_container_kek_keyring, recover_container_kek_epochs,
};
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, VerifiedContainerProjection};
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::transport::http::SyncHttpClient;

/// Fetches, verifies, checkpoints, and unwraps KEKs for `container_id`.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn verify_and_unwrap_container_impl<S, H, K, C>(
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
        storage,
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
        .ok_or_else(|| SyncError::protocol("verified projection missing leaf"))?;
    let leaf_k = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .ok_or_else(|| SyncError::protocol("verified projection missing leaf KEK"))?;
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
pub(in crate::sync) fn unwrap_and_cache_container_keks<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    recover_history_from_log: bool,
) -> Result<Zeroizing<[u8; 32]>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        ContainerProjectionWire::from_wire(projection),
        caller_keys,
        known_keks,
    )?;
    for (k, v) in unwrapped {
        let _ = known_keks.insert(k, v);
    }
    let keks_arr = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container projection missing containerKeks"))?;
    let leaf_kek_level = keks_arr
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf KEK"))?;
    let cid = req_field(leaf_kek_level, "containerId", "leaf containerKek")?;
    let leaf_ep_id = req_field(leaf_kek_level, "containerKeyEpochId", "leaf containerKek")?;
    let leaf_ep_u64 = leaf_kek_level
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("leaf containerKek missing containerKeyEpoch"))?;
    let leaf_ep = u32::try_from(leaf_ep_u64)
        .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
    let leaf_kek = known_keks.get(leaf_ep_id).cloned().ok_or_else(|| {
        SyncError::Crypto(format!("failed to unwrap leaf KEK for container {cid}"))
    })?;

    if recover_history_from_log && leaf_ep > 1 {
        let mut parent_keks: tearleads_core::canonical::StringMap<(String, Zeroizing<[u8; 32]>)> =
            tearleads_core::canonical::StringMap::new();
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
        let log_epochs = fetch_container_kek_log(storage, client, cid, None, Some(leaf_ep))?;
        let parsed_epochs = parse_container_kek_log_epochs(&log_epochs)?;
        let keyring = parse_optional_container_kek_keyring(leaf_kek_level.get("keyring"));
        let recovered = recover_container_kek_epochs(
            crypto,
            &ContainerKekRecoveryInput {
                container_id: ContainerId::new(cid),
                current_epoch: leaf_ep,
                current_epoch_id: leaf_ep_id,
                current_kek: &leaf_kek,
                current_keyring: keyring.as_ref(),
                log_epochs: &parsed_epochs,
                parent_keks_by_epoch_id: &parent_keks,
            },
        )?;
        for (ep, kek) in recovered.by_epoch {
            let ep_id = compute_container_kek_material_id(cid, ep, &kek)?;
            let _ = known_keks.insert(ep_id, kek);
        }
    }
    Ok(leaf_kek)
}

pub(in crate::sync) fn open_bundle_sealed_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    bundle: &Value,
    current_epoch: u32,
    current_comm: &str,
    current_dek: &[u8; 32],
    by_epoch: &mut crate::sync::trust::device_keys::EpochSecretMap,
) {
    if current_epoch > 1
        && let Some(kr) = bundle.get("sealedKeyring").filter(|v| !v.is_null())
        && let (Some(iv), Some(sealed)) = (
            kr.get("iv").and_then(Value::as_str),
            kr.get("sealed").and_then(Value::as_str),
        )
    {
        // A compromised authorized writer may poison `sealedKeyring` while still
        // validly signing the bundle; fall back to WrapBackstop (`/dek-log`)
        // instead of blocking readers from decrypting current or backstop epochs.
        let Ok(opened) = open_document_dek_keyring(
            crypto,
            document_id,
            current_epoch,
            current_comm,
            iv,
            sealed,
            current_dek,
        ) else {
            return;
        };
        let mut verified = Vec::with_capacity(opened.len());
        for entry in opened {
            let Ok(expected) = derive_document_content_key_commitment(
                document_id,
                entry.content_key_epoch,
                &entry.key_material,
            ) else {
                return;
            };
            if expected != entry.content_key_commitment {
                return;
            }
            verified.push((entry.content_key_epoch, entry.key_material));
        }
        for (ep, km) in verified {
            let _ = by_epoch.insert(ep, km);
        }
    }
}

pub(crate) fn persist_verified_container_path_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::protocol("verified container projection missing non-empty path")
        })?;
    let mut checkpoints = Vec::with_capacity(path.len());
    let mut bundle_rows = Vec::with_capacity(path.len());
    for bundle in path {
        let mh = req_field(bundle, "manifestHash", "container path bundle")?;
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("container path bundle missing state"))?;
        let cid = req_field(state, "containerId", "container path bundle.state")?;
        let org_id = req_field(state, "organizationId", "container path bundle.state")?;
        let epoch = state.get("epoch").and_then(Value::as_i64).ok_or_else(|| {
            SyncError::protocol("container path bundle.state missing integer epoch")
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
pub(in crate::sync) fn build_attachment_access_material(
    doc_projection: &Value,
    document_id: &str,
) -> Result<AttachmentAccessMaterial, SyncError> {
    let organization_id = extract_doc_org_id(doc_projection)?;
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let doc_state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let kek_targets = doc_projection
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    let document_manifest_hash =
        verified_link_set_manifest_hash(doc_projection, kek_targets)?.to_owned();
    let authorizing_container_path_refs = build_authorizing_path_refs(doc_projection)?;
    let authorizing_container_manifest_hashes =
        collect_authorizing_manifest_hashes(doc_projection)?;
    let verified_targets = resolve_verified_wrap_targets(doc_projection, doc_state, kek_targets)?;

    let mut wrap_targets = Vec::with_capacity(verified_targets.len());
    let mut container_public_keys_by_epoch_id = tearleads_core::canonical::StringMap::new();
    for t in verified_targets {
        let _ = container_public_keys_by_epoch_id.insert(t.key_epoch_id.clone(), t.public_key);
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
