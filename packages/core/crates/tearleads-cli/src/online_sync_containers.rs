//! Container manifest path verification and container KEK unwrapping
//! (direct user wraps, principal wraps, parent container wraps, sealed
//! keyrings, and `/kek-log` backstops) for [`crate::online_sync`].

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_all_containers, upsert_container,
};
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::crawl_container_parent_lane;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
    unwrap_container_kek_parent_wrap,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections::{
    ContainerBundleVerificationContext, fetch_container_kek_log, recover_container_kek_epochs,
    verify_container_manifest_bundle,
};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::online_sync_docs::{
    PullVerifiedDocumentInput, read_container_metadata_from_doc, verify_and_pull_document,
};
use crate::online_sync_keys::{DecodedEnv, SyncKeyContext, decode_envelope_refs, req_str, req_u32};

const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";

const MAX_CONTAINERS_PER_SYNC: usize = 100_000;

/// Crawls the root parent lane and BFS-crawls child parent lanes for every
/// container belonging to `target_org_ids`, returning them parent-first.
pub(crate) fn crawl_target_container_tree<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    target_org_ids: &BTreeSet<String>,
    now_iso: &str,
) -> Result<Vec<ContainerRecord>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let rev = random_uuid_v4(rng)?;
    let root_outcome = crawl_container_parent_lane(storage, client, None, &rev, now_iso)?;
    if let Some(failure) = root_outcome.lane_failure {
        return Err(CliError::Runtime(format!(
            "failed to discover root containers (HTTP {}): {}",
            failure.status, failure.error
        )));
    }

    let mut queue = VecDeque::new();
    let mut queued = BTreeSet::new();
    for ctr in list_all_containers(storage)? {
        if target_org_ids.contains(&ctr.organization_id) && queued.insert(ctr.id.clone()) {
            queue.push_back(ctr.id);
        }
    }

    let mut visited = 0_usize;
    while let Some(parent_id) = queue.pop_front() {
        visited += 1;
        if visited > MAX_CONTAINERS_PER_SYNC {
            return Err(SyncError::Protocol(
                "container tree crawl exceeded maximum safety bound".to_owned(),
            )
            .into());
        }
        let outcome =
            crawl_container_parent_lane(storage, client, Some(&parent_id), &rev, now_iso)?;
        if let Some(failure) = outcome.lane_failure {
            return Err(CliError::Runtime(format!(
                "failed to discover child containers of {parent_id} (HTTP {}): {}",
                failure.status, failure.error
            )));
        }
        for child_id in outcome.hydrated_container_ids {
            if let Some(child) = get_container(storage, &child_id)?
                && target_org_ids.contains(&child.organization_id)
                && queued.insert(child.id.clone())
            {
                queue.push_back(child.id);
            }
        }
    }

    let target_containers: Vec<ContainerRecord> = list_all_containers(storage)?
        .into_iter()
        .filter(|c| target_org_ids.contains(&c.organization_id))
        .collect();
    Ok(order_containers_parent_first(target_containers))
}

fn order_containers_parent_first(containers: Vec<ContainerRecord>) -> Vec<ContainerRecord> {
    let by_id: BTreeMap<String, ContainerRecord> =
        containers.into_iter().map(|c| (c.id.clone(), c)).collect();
    let mut ordered = Vec::with_capacity(by_id.len());
    let mut placed = BTreeSet::new();
    for _ in 0..=by_id.len() {
        let mut progressed = false;
        for (id, ctr) in &by_id {
            if placed.contains(id) {
                continue;
            }
            let parent_ready = ctr
                .parent_id
                .as_deref()
                .is_none_or(|pid| !by_id.contains_key(pid) || placed.contains(pid));
            if parent_ready {
                let _ = placed.insert(id.clone());
                ordered.push(ctr.clone());
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
    }
    for (id, ctr) in by_id {
        if !placed.contains(&id) {
            ordered.push(ctr);
        }
    }
    ordered
}

/// Verifies every manifest along a container keying path (root -> leaf) and
/// unwraps each level's container KEK (plus any historical epochs).
pub(crate) fn verify_and_unwrap_container_path<S, H, K, C>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    projection: &Value,
    now_iso: &str,
) -> Result<Vec<Value>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::Protocol("container projection missing path".to_owned()))?;
    let kek_levels = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("container projection missing containerKeks".to_owned())
        })?;
    if path.len() != kek_levels.len() {
        return Err(SyncError::Protocol(
            "container projection path and containerKeks lengths differ".to_owned(),
        )
        .into());
    }

    let mut verified_entries: Vec<Value> = Vec::with_capacity(path.len());
    for (bundle, kek_level) in path.iter().zip(kek_levels.iter()) {
        let parent_path = if verified_entries.is_empty() {
            None
        } else {
            Some(Value::Array(verified_entries.clone()))
        };
        let prev_manifest = verify_manifest_history(
            keys,
            storage,
            client,
            kek_level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
                .map_or(&[], Vec::as_slice),
            parent_path.as_ref(),
            now_iso,
        )?;
        let signer_pk = keys.resolve_event_signer(storage, client, bundle, now_iso)?;
        let principal_policies = keys.principal_policies_value();
        let summary = verify_container_manifest_bundle(
            storage,
            &ContainerBundleVerificationContext {
                bundle,
                signer_public_key: &signer_pk,
                previous_manifest: prev_manifest.as_ref(),
                previous_container_path: None,
                parent_container_path: parent_path.as_ref(),
                destination_parent_container_path: None,
                principal_policies: principal_policies.as_ref(),
                persist_checkpoint: true,
                now_iso,
            },
        )?;
        unwrap_kek_level(
            keys,
            client,
            crypto,
            bundle,
            kek_level,
            &summary.container_id,
        )?;
        if let Ok(served) = to_served_access_manifest_bundle(bundle) {
            keys.held_citations.insert_served_bundle(served);
        }
        verified_entries.push(manifest_path_entry(bundle));
    }
    Ok(verified_entries)
}

fn verify_manifest_history<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    history: &[Value],
    parent_path: Option<&Value>,
    now_iso: &str,
) -> Result<Option<Value>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut prev: Option<Value> = None;
    for hist_bundle in history {
        let signer_pk = keys.resolve_event_signer(storage, client, hist_bundle, now_iso)?;
        let principal_policies = keys.principal_policies_value();
        let _ = verify_container_manifest_bundle(
            storage,
            &ContainerBundleVerificationContext {
                bundle: hist_bundle,
                signer_public_key: &signer_pk,
                previous_manifest: prev.as_ref(),
                previous_container_path: None,
                parent_container_path: parent_path,
                destination_parent_container_path: None,
                principal_policies: principal_policies.as_ref(),
                persist_checkpoint: false,
                now_iso,
            },
        )?;
        prev = Some(manifest_ref_obj(hist_bundle));
    }
    Ok(prev)
}

fn unwrap_kek_level<H, K, C>(
    keys: &mut SyncKeyContext,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    bundle: &Value,
    kek_level: &Value,
    container_id: &str,
) -> Result<(), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let epoch_id = req_str(kek_level, "containerKeyEpochId", "container KEK level")?;
    let epoch = req_u32(kek_level, "containerKeyEpoch", "container KEK level")?;
    if keys.container_keks_by_epoch_id.contains_key(epoch_id) {
        return Ok(());
    }
    let wraps = kek_level
        .get("wraps")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol("container KEK level missing wraps".to_owned()))?;
    let parent_epoch_id = kek_level
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);

    let kek = try_unwrap_direct_or_principal_kek(keys, wraps)
        .or_else(|| try_unwrap_parent_kek(keys, parent_epoch_id, wraps))
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "could not unwrap container KEK {epoch_id} for {container_id}"
            ))
        })?;

    if compute_container_kek_material_id(container_id, epoch, &kek)? != epoch_id {
        return Err(SyncError::Crypto(
            "unwrapped container KEK does not match containerKeyEpochId".to_owned(),
        )
        .into());
    }
    if let Some(signed_pk) = bundle
        .get("state")
        .and_then(|s| s.get("containerKeyPublicKey"))
        .and_then(Value::as_str)
    {
        let pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
        if encode_canonical_base64(&pair.public_key) != signed_pk {
            return Err(SyncError::Crypto(
                "unwrapped container KEK disagrees with signed containerKeyPublicKey".to_owned(),
            )
            .into());
        }
    }
    let _ = keys
        .container_keks_by_epoch_id
        .insert(epoch_id.to_owned(), (container_id.to_owned(), kek.clone()));

    if epoch > 1 {
        let log_epochs = if kek_level.get("keyring").is_some_and(|v| !v.is_null()) {
            Vec::new()
        } else {
            fetch_container_kek_log(client, container_id, None, Some(epoch))?
        };
        let recovered = recover_container_kek_epochs(
            crypto,
            container_id,
            epoch,
            epoch_id,
            &kek,
            kek_level.get("keyring"),
            &log_epochs,
            &keys.container_keks_by_epoch_id,
        )?;
        for (hist_ep, hist_kek) in recovered.by_epoch {
            let hist_id = compute_container_kek_material_id(container_id, hist_ep, &hist_kek)?;
            let _ = keys
                .container_keks_by_epoch_id
                .entry(hist_id)
                .or_insert_with(|| (container_id.to_owned(), hist_kek));
        }
    }
    Ok(())
}

fn try_unwrap_direct_or_principal_kek(
    keys: &SyncKeyContext,
    wraps: &[Value],
) -> Option<Zeroizing<[u8; 32]>> {
    let non_container: Vec<Value> = wraps
        .iter()
        .filter(|w| w.get("recipientKind").and_then(Value::as_str) != Some("container"))
        .cloned()
        .collect();
    let decoded = decode_envelope_refs(&non_container, "recipientKeyFingerprint");
    let refs: Vec<WrappedDekRef<'_>> = decoded.iter().map(DecodedEnv::as_ref).collect();
    for sk in keys
        .user_unwrap_keys
        .iter()
        .chain(keys.principal_unwrap_keys.values())
    {
        if let Ok(raw) = unwrap_dek(refs.iter().copied(), sk)
            && let Ok(arr) = <[u8; 32]>::try_from(raw.as_slice())
        {
            return Some(Zeroizing::new(arr));
        }
    }
    None
}

fn try_unwrap_parent_kek(
    keys: &SyncKeyContext,
    parent_epoch_id: Option<&str>,
    wraps: &[Value],
) -> Option<Zeroizing<[u8; 32]>> {
    let parent_ep_id = parent_epoch_id?;
    let (parent_cid, parent_kek) = keys.container_keks_by_epoch_id.get(parent_ep_id)?;
    for wrap in wraps {
        let is_parent = wrap.get("recipientKind").and_then(Value::as_str) == Some("container")
            || wrap.get("recipientType").and_then(Value::as_str) == Some("parent_container");
        if !is_parent {
            continue;
        }
        if let Some(ep) = wrap.get("recipientKeyEpochId").and_then(Value::as_str)
            && ep != parent_ep_id
        {
            continue;
        }
        if let (Some(kem_ct), Some(wrapped)) = (
            wrap.get("kemCipherText").and_then(Value::as_str),
            wrap.get("wrappedKey").and_then(Value::as_str),
        ) && let Ok(kek) =
            unwrap_container_kek_parent_wrap(parent_cid, parent_kek, kem_ct, wrapped)
        {
            return Some(kek);
        }
    }
    None
}

/// Compact `{ manifestHash, state }` predecessor reference for manifest verification.
pub(crate) fn manifest_ref_obj(bundle: &Value) -> Value {
    json!({
        "manifestHash": bundle.get("manifestHash").cloned().unwrap_or(Value::Null),
        "state": bundle.get("state").cloned().unwrap_or(Value::Null),
    })
}

/// Container path entry `{ manifestHash, state, principals }` for verification crossing.
pub(crate) fn manifest_path_entry(bundle: &Value) -> Value {
    json!({
        "manifestHash": bundle.get("manifestHash").cloned().unwrap_or(Value::Null),
        "state": bundle.get("state").cloned().unwrap_or(Value::Null),
        // Principal membership is resolved via the inline `principalPolicies` directory.
        "principals": [],
    })
}

/// Parameters for pulling a container's verified metadata Loro document.
pub(crate) struct PullContainerMetadataInput<'a> {
    pub(crate) meta_doc_id: &'a str,
    pub(crate) meta_doc: &'a Value,
    pub(crate) verified_paths: &'a [Vec<Value>],
    pub(crate) own_peer_id: u64,
    pub(crate) now_iso: &'a str,
}

/// Pulls, decrypts, and applies a container's metadata Loro document (`name`, `icon`).
pub(crate) fn pull_container_metadata_doc<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    ctr: &mut ContainerRecord,
    input: &PullContainerMetadataInput<'_>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let doc_manifest = input.meta_doc.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("metadataDocument missing documentManifest".to_owned())
    })?;
    let doc_kek_targets = input.meta_doc.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("metadataDocument missing documentKekTargets".to_owned())
    })?;
    let content_key_bundle = input.meta_doc.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("metadataDocument missing contentKeyBundle".to_owned())
    })?;
    let history: &[Value] = input
        .meta_doc
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let _ = verify_and_pull_document(
        keys,
        storage,
        client,
        &crypto,
        &PullVerifiedDocumentInput {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: &ctr.id,
            document_id: input.meta_doc_id,
            organization_id: &ctr.organization_id,
            primary_container_id: &ctr.id,
            own_peer_id: input.own_peer_id,
            doc_manifest,
            doc_manifest_history: history,
            doc_kek_targets,
            content_key_bundle,
            verified_paths: input.verified_paths,
            materialize: false,
            now_iso: input.now_iso,
        },
    )?;
    if let Ok(recon) = reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        &ctr.id,
        input.own_peer_id,
    ) {
        let (name, icon) = read_container_metadata_from_doc(&recon.doc);
        if name.is_some() || icon.is_some() {
            if name.is_some() {
                ctr.display_name = name;
            }
            if icon.is_some() {
                ctr.icon = icon;
            }
            input.now_iso.clone_into(&mut ctr.local_updated_at);
            upsert_container(storage, ctr)?;
        }
    }
    Ok(())
}
