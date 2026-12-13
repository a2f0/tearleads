//! Cryptographic trust helpers for [`super::executor::DefaultSyncLaneExecutor`]:
//! verified projection fetching (driving [`super::step_projection::FetchVerifiedProjectionStep`]
//! with on-demand peer chain warming and staged group policy warming) and
//! post-verification held-citation caching.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, PortError, RngPort, StoragePort};

use crate::blobs::PureRustBulkCrypto;

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::http::SyncHttpClient;
use super::projections_citations::{
    DecodedContainerProjectionItem, DecodedDocumentProjectionItem, HeldProjectionCitations,
    UsedHeldCitations, to_served_access_manifest_bundle,
};
use super::step_http::run_step_machine_blocking;
use super::step_projection::FetchVerifiedProjectionStep;

struct NoopRng;

impl RngPort for NoopRng {
    fn fill_bytes(&mut self, _dest: &mut [u8]) -> Result<(), PortError> {
        Err(PortError::Unavailable(
            "RNG not used during verified projection fetch".to_owned(),
        ))
    }
}

/// Fetches, warms any unknown peer chains and referenced `group` principal
/// policies (plus caller group ML-KEM unwrap keys), and cryptographically
/// verifies a single `ContainerWriterProjection`, retrying once after evicting
/// held citations.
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
    let mut step = FetchVerifiedProjectionStep::container(container_id);
    let mut warmed_users = BTreeSet::new();
    let mut rng = NoopRng;
    run_step_machine_blocking(
        exec,
        storage,
        client,
        &PureRustBulkCrypto,
        &mut rng,
        held,
        now_iso,
        |deps, incoming| step.step(deps, incoming, &mut warmed_users),
    )
}

/// Fetches, warms any unknown peer chains and referenced `group` principal
/// policies (plus caller group ML-KEM unwrap keys), and cryptographically
/// verifies a single `DocumentWriterProjection`, retrying once after evicting
/// held citations.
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
    let mut step = FetchVerifiedProjectionStep::document(document_id);
    let mut warmed_users = BTreeSet::new();
    let mut rng = NoopRng;
    run_step_machine_blocking(
        exec,
        storage,
        client,
        &PureRustBulkCrypto,
        &mut rng,
        held,
        now_iso,
        |deps, incoming| step.step(deps, incoming, &mut warmed_users),
    )
}

pub(super) fn used_citations_non_empty(used: &UsedHeldCitations) -> bool {
    !used.bundle_hashes.is_empty()
        || !used.kek_level_digests.is_empty()
        || !used.directory_state_hashes.is_empty()
}

pub(super) fn extract_container_projection_item(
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

pub(super) fn extract_document_projection_item(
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
