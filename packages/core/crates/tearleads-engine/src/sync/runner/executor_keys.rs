//! Container KEK / document DEK recovery and verified container projection
//! checkpointing for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::advance_access_manifest_checkpoint;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verified_manifests::write_verified_manifest_bundles;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::ids::ContainerId;
use crate::sync::keys::crypto_dek::{
    derive_document_content_key_commitment, open_document_dek_keyring,
};
use crate::sync::keys::crypto_kek::compute_container_kek_material_id;
use crate::sync::mutations::ContainerProjectionWire;
use crate::sync::mutations::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::projections::{
    ContainerKekRecoveryInput, fetch_container_kek_log, parse_container_kek_log_epochs,
    parse_optional_container_kek_keyring, recover_container_kek_epochs,
};
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, VerifiedContainerProjection};
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::runner::parse::VerifiedContainerProjectionRef;
pub(in crate::sync) use crate::sync::runner::parse::keys_parse::parse_attachment_access_material as build_attachment_access_material;
use crate::sync::runner::parse::keys_parse::{
    parse_bundle_sealed_keyring, parse_container_path_checkpoints,
    parse_container_projection_leaf_meta,
};
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::step_key_logs::VerifiedContainerPathRef;
use crate::sync::transport::http::SyncHttpClient;

/// Options for fetching, verifying, and unwrapping one container's KEK chain.
#[derive(Debug, Clone, Copy)]
pub struct ContainerUnwrapRequest<'a> {
    /// Target remote container ID.
    pub container_id: &'a str,
    /// When `true`, recover historical KEK epochs via `/containers/{id}/kek-log`.
    pub recover_history_from_log: bool,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl<'a> ContainerUnwrapRequest<'a> {
    /// Unwraps the current KEK chain without fetching `/kek-log`.
    #[must_use]
    pub const fn new(container_id: &'a str, now_iso: &'a str) -> Self {
        Self {
            container_id,
            recover_history_from_log: false,
            now_iso,
        }
    }

    /// Unwraps the current KEK chain and recovers historical epochs via `/kek-log`.
    #[must_use]
    pub const fn with_history(container_id: &'a str, now_iso: &'a str) -> Self {
        Self {
            container_id,
            recover_history_from_log: true,
            now_iso,
        }
    }
}

impl DefaultSyncLaneExecutor {
    /// Fetches, cryptographically verifies, checkpoints, and unwraps KEKs for
    /// `request.container_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP failure, verification refusal, KEK unwrap,
    /// or SQLite checkpoint rollback/equivocation.
    pub fn verify_and_unwrap_container<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        held_citations: &mut HeldProjectionCitations,
        request: ContainerUnwrapRequest<'_>,
    ) -> Result<VerifiedContainerProjection, SyncError> {
        let projection = fetch_and_verify_container_projection(
            self,
            storage,
            client,
            held_citations,
            request.container_id,
            request.now_iso,
        )?;
        let proj_ref = VerifiedContainerProjectionRef::from_verified(&projection);
        let caller = self.caller_keys().clone();
        let leaf_kek = unwrap_and_cache_container_keks(
            storage,
            client,
            crypto,
            proj_ref,
            &caller,
            self.known_container_keks_mut(),
            request.recover_history_from_log,
        )?;
        persist_verified_container_path_checkpoints(storage, proj_ref, request.now_iso)?;
        let (leaf_manifest_hash, leaf_key_epoch_id) =
            parse_container_projection_leaf_meta(proj_ref)?;
        Ok(VerifiedContainerProjection {
            projection,
            leaf_kek,
            leaf_key_epoch_id,
            leaf_manifest_hash,
        })
    }
}

/// Unwraps container KEKs along a verified `ContainerWriterProjection` and
/// optionally recovers older epochs via `/containers/{id}/kek-log`.
pub(in crate::sync) fn unwrap_and_cache_container_keks<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    projection: VerifiedContainerProjectionRef<'_>,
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
        ContainerProjectionWire::from_wire(projection.as_projection().as_raw()),
        caller_keys,
        known_keks,
    )?;
    for (k, v) in unwrapped {
        let _ = known_keks.insert(k, v);
    }
    let path = VerifiedContainerPathRef::from_verified(projection.as_projection().as_raw());
    let leaf = path.parse_leaf_kek_meta()?;
    let cid = leaf.container_id;
    let leaf_ep_id = leaf.epoch_id;
    let leaf_ep = leaf.epoch;
    let leaf_kek = known_keks.get(leaf_ep_id).cloned().ok_or_else(|| {
        SyncError::Crypto(format!("failed to unwrap leaf KEK for container {cid}"))
    })?;

    if recover_history_from_log && leaf_ep > 1 {
        let mut parent_keks: tearleads_core::canonical::StringMap<(String, Zeroizing<[u8; 32]>)> =
            tearleads_core::canonical::StringMap::new();
        path.for_each_ancestor_kek(|anc_cid, anc_ep_id| {
            if let Some(anc_kek) = known_keks.get(anc_ep_id) {
                let _ =
                    parent_keks.insert(anc_ep_id.to_owned(), (anc_cid.to_owned(), anc_kek.clone()));
            }
        });
        let log_epochs = fetch_container_kek_log(storage, client, cid, None, Some(leaf_ep))?;
        let parsed_epochs = parse_container_kek_log_epochs(&log_epochs)?;
        let recovered = recover_container_kek_epochs(
            crypto,
            &ContainerKekRecoveryInput {
                container_id: ContainerId::new(cid),
                current_epoch: leaf_ep,
                current_epoch_id: leaf_ep_id,
                current_kek: &leaf_kek,
                current_keyring: parse_optional_container_kek_keyring(leaf.keyring).as_ref(),
                log_epochs: &parsed_epochs,
                parent_keks_by_epoch_id: &parent_keks,
            },
        )?;
        for (ep, kek) in recovered {
            let ep_id = compute_container_kek_material_id(cid, ep, &kek)?;
            let _ = known_keks.insert(ep_id, kek);
        }
    }
    Ok(leaf_kek)
}

pub(in crate::sync) fn open_bundle_sealed_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    bundle: ContentKeyBundleWire<'_>,
    current_epoch: u32,
    current_comm: &str,
    current_dek: &[u8; 32],
    by_epoch: &mut crate::sync::trust::device_keys::EpochSecretMap,
) {
    if current_epoch > 1
        && let Some((iv, sealed)) = parse_bundle_sealed_keyring(bundle)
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
    projection: VerifiedContainerProjectionRef<'_>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let (checkpoints, bundle_rows) = parse_container_path_checkpoints(projection, now_iso)?;
    run_in_savepoint(storage, "persist_ctr_proj_cp", |tx| {
        for cp in &checkpoints {
            let _ = advance_access_manifest_checkpoint(tx, cp)?;
        }
        write_verified_manifest_bundles(tx, &bundle_rows, now_iso)?;
        Ok(())
    })?;
    Ok(())
}
