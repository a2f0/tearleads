//! Cryptographic trust helpers for [`super::executor::DefaultSyncLaneExecutor`]:
//! device-chain signer registration, verified projection fetching with
//! held-citation eviction retry, and post-verification citation caching.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::{HeldSigningKey, UserDeviceChain};

use crate::blobs::BlobStorePort;

use super::SyncError;
use super::coordinator_types::SyncLaneExecutor;
use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_attach::execute_attachment_sync;
use super::executor_doc::execute_document_sync;
use super::executor_principals::warm_referenced_group_policies_for_projection;
use super::hex_lower;
use super::http::SyncHttpClient;
use super::mutations::author::GroupPrincipalPolicyRef;
use super::mutations::projection_verify::{
    verify_container_writer_projection, verify_document_writer_projection,
};
use super::projections::{query_container_writer_projections, query_document_writer_projections};
use super::projections_citations::{
    DecodedContainerProjectionItem, DecodedDocumentProjectionItem, HeldProjectionCitations,
    UsedHeldCitations, to_served_access_manifest_bundle,
};

/// Registers a user's root identity key (`signing-key:<root_fp>`, `"root"`) and
/// every *active* verified device signing key held in `chain` into `signers`,
/// evicting any previously registered keys for `chain.user_id` once all active
/// key fingerprints in `chain` have been verified (so removed/revoked devices
/// are never trusted as current signers).
pub(super) fn register_chain_signers(
    signers: &mut BTreeMap<WriterKeyIdentity, Vec<u8>>,
    root_signing_public_key: &[u8],
    chain: &UserDeviceChain,
) -> Result<(), SyncError> {
    let root_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    if root_fp != chain.root_signing_key_fingerprint {
        return Err(SyncError::Crypto(format!(
            "root signing public key fingerprint disagrees with device chain for {}",
            chain.user_id
        )));
    }
    let mut next_entries: Vec<(WriterKeyIdentity, Vec<u8>)> = Vec::new();
    let root_device_id = format!("signing-key:{root_fp}");
    next_entries.push((
        WriterKeyIdentity::new(&chain.user_id, &root_device_id, &root_fp),
        root_signing_public_key.to_vec(),
    ));
    next_entries.push((
        WriterKeyIdentity::new(&chain.user_id, "root", &root_fp),
        root_signing_public_key.to_vec(),
    ));
    for dev in &chain.devices {
        if !dev.active {
            continue;
        }
        if let HeldSigningKey::Bytes(ref pk) = dev.signing_public_key {
            let actual_fp = hex_lower(&sha256_bytes(pk));
            if actual_fp != dev.signing_key_fingerprint {
                return Err(SyncError::Crypto(format!(
                    "device {} signing public key disagrees with signed chain fingerprint",
                    dev.device_id
                )));
            }
            if let Some(ref head_sh) = chain.head_state_hash
                && let Some(signer_name) = device_signer_name(&dev.device_id, head_sh)
            {
                next_entries.push((
                    WriterKeyIdentity::new(
                        &chain.user_id,
                        &signer_name,
                        &dev.signing_key_fingerprint,
                    ),
                    pk.clone(),
                ));
            }
            next_entries.push((
                WriterKeyIdentity::new(
                    &chain.user_id,
                    &dev.device_id,
                    &dev.signing_key_fingerprint,
                ),
                pk.clone(),
            ));
        }
    }
    signers.retain(|id, _| id.writer_user_id != chain.user_id);
    for (id, pk) in next_entries {
        let _ = signers.insert(id, pk);
    }
    Ok(())
}

/// Fetches, warms any referenced `group` principal policies (and caller group
/// ML-KEM unwrap keys), and cryptographically verifies a single
/// `ContainerWriterProjection`, retrying once after evicting held citations.
pub(super) fn fetch_and_verify_container_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    now_iso: &str,
) -> Result<Value, SyncError> {
    let ids = vec![container_id.to_owned()];
    for attempt in 0..2_u8 {
        let batch = query_container_writer_projections(client, &ids, false, held)?;
        let projection = extract_container_projection_item(batch.results, container_id)?;
        let (author_uid, signers, groups, caller_keys) = exec.split_trust_mut();
        let verify_res = warm_referenced_group_policies_for_projection(
            storage,
            client,
            &projection,
            author_uid,
            signers,
            groups,
            caller_keys,
            now_iso,
        )
        .and_then(|()| verify_container_writer_projection(&projection, &[], signers, groups));
        match verify_res {
            Ok(()) => {
                cache_verified_container_projection(held, &projection);
                return Ok(projection);
            }
            Err(_) if attempt == 0 && used_citations_non_empty(&batch.used_citations) => {
                held.evict_used(&batch.used_citations);
            }
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Crypto(format!(
        "container projection verification exhausted retries for {container_id}"
    )))
}

/// Fetches, warms any referenced `group` principal policies (and caller group
/// ML-KEM unwrap keys), and cryptographically verifies a single
/// `DocumentWriterProjection`, retrying once after evicting held citations.
pub(super) fn fetch_and_verify_document_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    now_iso: &str,
) -> Result<Value, SyncError> {
    let ids = vec![document_id.to_owned()];
    for attempt in 0..2_u8 {
        let batch = query_document_writer_projections(client, &ids, held)?;
        let projection = extract_document_projection_item(batch.results, document_id)?;
        let (author_uid, signers, groups, caller_keys) = exec.split_trust_mut();
        let verify_res = warm_referenced_group_policies_for_projection(
            storage,
            client,
            &projection,
            author_uid,
            signers,
            groups,
            caller_keys,
            now_iso,
        )
        .and_then(|()| verify_document_writer_projection(&projection, signers, groups));
        match verify_res {
            Ok(()) => {
                cache_verified_document_projection(held, &projection);
                return Ok(projection);
            }
            Err(_) if attempt == 0 && used_citations_non_empty(&batch.used_citations) => {
                held.evict_used(&batch.used_citations);
            }
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Crypto(format!(
        "document projection verification exhausted retries for {document_id}"
    )))
}

/// Read-only document projection refresh (reuses already-warmed `group_policies`
/// inside attachment upload/detach callbacks where `storage` is borrowed).
pub(super) fn fetch_and_verify_document_projection_cached<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> Result<Value, SyncError> {
    let ids = vec![document_id.to_owned()];
    for attempt in 0..2_u8 {
        let batch = query_document_writer_projections(client, &ids, held)?;
        let projection = extract_document_projection_item(batch.results, document_id)?;
        match verify_document_writer_projection(&projection, signer_public_keys, group_policies) {
            Ok(()) => {
                cache_verified_document_projection(held, &projection);
                return Ok(projection);
            }
            Err(_) if attempt == 0 && used_citations_non_empty(&batch.used_citations) => {
                held.evict_used(&batch.used_citations);
            }
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Crypto(format!(
        "document projection verification exhausted retries for {document_id}"
    )))
}

fn used_citations_non_empty(used: &UsedHeldCitations) -> bool {
    !used.bundle_hashes.is_empty()
        || !used.kek_level_digests.is_empty()
        || !used.directory_state_hashes.is_empty()
}

fn extract_container_projection_item(
    results: Vec<DecodedContainerProjectionItem>,
    container_id: &str,
) -> Result<Value, SyncError> {
    for item in results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id: cid,
                projection,
                ..
            } if cid == container_id => return Ok(projection),
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
            } if cid == container_id => {
                return Err(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                });
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "container projection query omitted {container_id}"
    )))
}

fn extract_document_projection_item(
    results: Vec<DecodedDocumentProjectionItem>,
    document_id: &str,
) -> Result<Value, SyncError> {
    for item in results {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id: did,
                projection,
            } if did == document_id => return Ok(projection),
            DecodedDocumentProjectionItem::Failure {
                document_id: did,
                failure,
            } if did == document_id => {
                return Err(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                });
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "document projection query omitted {document_id}"
    )))
}

/// Caches verified manifest bundles and KEK levels from a verified
/// `ContainerWriterProjection` into `held`.
pub(super) fn cache_verified_container_projection(
    held: &mut HeldProjectionCitations,
    projection: &Value,
) {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        for bundle in path {
            if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                held.insert_served_bundle(served);
            }
        }
    }
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                        held.insert_served_bundle(served);
                    }
                }
            }
            let _ = held.insert_kek_level(level.clone());
        }
    }
}

/// Caches verified manifest bundles and KEK levels from a verified
/// `DocumentWriterProjection` into `held`.
pub(super) fn cache_verified_document_projection(
    held: &mut HeldProjectionCitations,
    doc_projection: &Value,
) {
    if let Some(m) = doc_projection.get("documentManifest")
        && let Ok(served) = to_served_access_manifest_bundle(m)
    {
        held.insert_served_bundle(served);
    }
    for field in [
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        if let Some(arr) = doc_projection.get(field).and_then(Value::as_array) {
            for bundle in arr {
                if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                    held.insert_served_bundle(served);
                }
            }
        }
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            cache_verified_container_projection(held, p);
        }
    }
    if let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    {
        for p in public_paths {
            if let Some(arr) = p.get("path").and_then(Value::as_array) {
                for bundle in arr {
                    if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                        held.insert_served_bundle(served);
                    }
                }
            }
        }
    }
}

impl<S, H, B, C, K, R> SyncLaneExecutor<S, H, B, C, K, R> for DefaultSyncLaneExecutor
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn sync_document(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        execute_document_sync(
            self,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            app_kind,
            local_id,
            document_id,
            now_iso,
        )
    }

    fn sync_attachments(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        blob_store: &mut B,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        execute_attachment_sync(
            self,
            storage,
            client,
            blob_store,
            crypto,
            rng,
            held_citations,
            local_id,
            document_id,
            now_iso,
        )
    }
}
