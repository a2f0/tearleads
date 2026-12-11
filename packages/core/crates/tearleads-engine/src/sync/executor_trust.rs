//! Cryptographic trust helpers for [`super::executor::DefaultSyncLaneExecutor`]:
//! verified projection fetching with held-citation eviction retry and
//! post-verification citation caching.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::BlobStorePort;

use super::SyncError;
use super::coordinator_types::SyncLaneExecutor;
use super::document_stale_heal_support::collect_document_container_keks;
use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_attach::execute_attachment_sync;
use super::executor_doc::execute_document_sync;
use super::executor_keys::unwrap_and_cache_container_keks;
use super::executor_principals::warm_referenced_group_policies_for_projection;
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

/// Unwraps current (and optionally unrecovered historical `/kek-log`) container
/// KEKs along a verified `DocumentWriterProjection`'s authorizing paths.
pub(super) fn hydrate_projection_keks<H, K, C>(
    exec: &mut DefaultSyncLaneExecutor,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    doc_projection: &Value,
    recover_history: bool,
) -> Result<(), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let collected = collect_document_container_keks(
        crypto,
        doc_projection,
        exec.caller_keys(),
        exec.known_container_keks(),
    )?;
    for (k, v) in collected {
        let _ = exec.known_container_keks_mut().insert(k, v);
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        let caller = exec.caller_keys().clone();
        let mut any_ok = false;
        let mut first_err: Option<SyncError> = None;
        for p in paths {
            let leaf = p
                .get("containerKeks")
                .and_then(Value::as_array)
                .and_then(|a| a.last());
            let cid = leaf
                .and_then(|k| k.get("containerId"))
                .and_then(Value::as_str);
            let ep = leaf
                .and_then(|k| k.get("containerKeyEpoch"))
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok());
            let need_log = recover_history
                && ep.is_some_and(|e| {
                    e > 1
                        && cid.is_some_and(|id| {
                            exec.recovered_kek_log_epochs_mut()
                                .get(id)
                                .copied()
                                .is_none_or(|prev| prev < e)
                        })
                });
            if recover_history && !need_log {
                any_ok = true;
                continue;
            }
            match unwrap_and_cache_container_keks(
                client,
                crypto,
                p,
                &caller,
                exec.known_container_keks_mut(),
                need_log,
            ) {
                Ok(_) => {
                    if need_log && let (Some(id), Some(e)) = (cid, ep) {
                        let _ = exec.recovered_kek_log_epochs_mut().insert(id.to_owned(), e);
                    }
                    any_ok = true;
                }
                Err(err) if first_err.is_none() => first_err = Some(err),
                Err(_) => {}
            }
        }
        if !any_ok && let Some(err) = first_err {
            return Err(err);
        }
    }
    Ok(())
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
