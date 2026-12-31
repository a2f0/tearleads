//! Batched writer-projection fetching (`POST /containers/writer-projections/query`
//! and `POST /documents/writer-projections/query`) and KEK/DEK log pagination
//! (`GET /containers/{id}/kek-log`, `GET /documents/{id}/dek-log`).

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::http::SyncHttpClient;
pub(in crate::sync) use super::proj::projections_bundle_parse::extract_cited_held_citations;
pub(crate) use super::proj::projections_bundle_parse::parse_document_content_key_bundle_wire;
pub(in crate::sync) use super::proj::projections_logs_parse::{
    KeyLogSpec, build_key_log_path, parse_key_log_page,
};
pub(crate) use super::proj::projections_logs_parse::{
    parse_container_kek_log_epochs, parse_document_dek_log_epochs,
    parse_optional_container_kek_keyring, parse_optional_document_dek_keyring,
};
pub(crate) use super::projections_logs::{
    ContainerKekRecoveryInput, DocumentDekRecoveryInput, recover_container_kek_epochs,
    recover_document_dek_epochs,
};
pub use super::projections_logs::{
    RecoveredContainerKeks, RecoveredDocumentDeks, unwrap_document_dek_from_targets,
};
pub(crate) use super::projections_verify::verify_signed_document_content_key_bundle;
pub use super::projections_verify::{
    ContainerBundleVerificationContext, DocumentBundleVerificationContext,
    VerifiedContainerManifestSummary, VerifiedDocumentKeyBundleSummary,
    VerifiedDocumentManifestSummary, verify_container_manifest_bundle,
    verify_document_link_set_bundle,
};
use super::projections_wire::{
    DecodedContainerProjectionBatch, DecodedDocumentProjectionBatch, HeldProjectionCitations,
    MAX_WRITER_PROJECTION_BATCH_ITEMS, UsedHeldCitations,
    decode_container_writer_projections_batch, decode_document_writer_projections_batch,
};
use super::{SyncError, validate_path_segment};

/// The signed proofs that containers were deleted.
pub mod deletion;
pub(in crate::sync) mod deletion_parse;
mod deletion_standing;

/// Asks for the proof of every container that was deleted.
pub(super) const INCLUDE_DELETION_PROOFS: &str = "includeDeletionProofs";
/// Maximum pages fetched from `/kek-log` or `/dek-log` (`65536 / 256 = 256`).
pub const MAX_KEY_LOG_PAGES: usize = 256;
/// Maximum epochs allowed per KEK/DEK log page.
pub const KEY_LOG_PAGE_LIMIT: usize = 256;
/// Maximum retained wraps allowed per container KEK log epoch.
pub const MAX_CONTAINER_KEK_WRAPS_PER_EPOCH: usize = 16;

/// Queries `POST /containers/writer-projections/query` in batches of up to 32
/// unique container IDs, decoding wire bundles with `held` citations and
/// retrying once without citations if a held citation fails decoding.
///
/// `held` is read for `knownCitations` and mutated only to evict cited entries
/// on decode-retry; callers populate `held` ONLY after cryptographic signature
/// verification (`verify_container_manifest_bundle`) succeeds.
///
/// # Errors
/// Returns [`SyncError`] on invalid input, HTTP error, or malformed response.
pub fn query_container_writer_projections(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    container_ids: &[String],
    held: &mut HeldProjectionCitations,
) -> Result<DecodedContainerProjectionBatch, SyncError> {
    query_containers(storage, client, container_ids, None, held)
}

/// As [`query_container_writer_projections`], and asks for the proof of every container
/// that was deleted.
///
/// # Errors
/// As [`query_container_writer_projections`].
pub fn query_containers_or_deletions(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    container_ids: &[String],
    held: &mut HeldProjectionCitations,
) -> Result<DecodedContainerProjectionBatch, SyncError> {
    query_containers(
        storage,
        client,
        container_ids,
        Some(INCLUDE_DELETION_PROOFS),
        held,
    )
}

fn query_containers(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    container_ids: &[String],
    extra: Option<&str>,
    held: &mut HeldProjectionCitations,
) -> Result<DecodedContainerProjectionBatch, SyncError> {
    let unique = deduplicate_non_empty(container_ids, "containerIds")?;
    let mut all = Vec::with_capacity(unique.len());
    let mut used = UsedHeldCitations::default();
    for chunk in unique.chunks(MAX_WRITER_PROJECTION_BATCH_ITEMS) {
        let mut body = Map::new();
        body.insert(
            "containerIds".to_owned(),
            Value::Array(chunk.iter().cloned().map(Value::String).collect()),
        );
        if let Some(extra) = extra {
            body.insert(extra.to_owned(), Value::Bool(true));
        }
        let citations = held.to_request_json();
        let has_citations = citations.is_some();
        if let Some(c) = citations {
            body.insert("knownCitations".to_owned(), c);
        }
        let resp = client.post_json_verified(
            storage,
            "/containers/writer-projections/query",
            Some(&Value::Object(body.clone())),
            true,
        )?;
        let batch = match decode_container_writer_projections_batch(&resp, chunk, held) {
            Ok(batch) => batch,
            Err(_) if has_citations => {
                let cited = extract_cited_held_citations(&resp);
                let retry_resp = retry_query_without_citations(
                    storage,
                    client,
                    "/containers/writer-projections/query",
                    body,
                    &cited,
                    held,
                )?;
                decode_container_writer_projections_batch(&retry_resp, chunk, held)?
            }
            Err(err) => return Err(err),
        };
        all.extend(batch.results);
        merge_used_citations(&mut used, batch.used_citations);
    }
    Ok(DecodedContainerProjectionBatch {
        results: all,
        used_citations: used,
    })
}

/// Queries `POST /documents/writer-projections/query` in batches of up to 32
/// unique document IDs, decoding wire bundles with `held` citations and
/// retrying once without citations if a held citation fails decoding.
///
/// `held` is read for `knownCitations` and mutated only to evict cited entries
/// on decode-retry; callers populate `held` ONLY after cryptographic signature
/// verification (`verify_document_link_set_bundle`) succeeds.
///
/// # Errors
/// Returns [`SyncError`] on invalid input, HTTP error, or malformed response.
pub fn query_document_writer_projections(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    document_ids: &[String],
    held: &mut HeldProjectionCitations,
) -> Result<DecodedDocumentProjectionBatch, SyncError> {
    let unique = deduplicate_non_empty(document_ids, "documentIds")?;
    let mut all = Vec::with_capacity(unique.len());
    let mut used = UsedHeldCitations::default();
    for chunk in unique.chunks(MAX_WRITER_PROJECTION_BATCH_ITEMS) {
        let mut body = Map::new();
        body.insert(
            "documentIds".to_owned(),
            Value::Array(chunk.iter().cloned().map(Value::String).collect()),
        );
        let citations = held.to_request_json();
        let has_citations = citations.is_some();
        if let Some(c) = citations {
            body.insert("knownCitations".to_owned(), c);
        }
        let resp = client.post_json_verified(
            storage,
            "/documents/writer-projections/query",
            Some(&Value::Object(body.clone())),
            true,
        )?;
        let batch = match decode_document_writer_projections_batch(&resp, chunk, held) {
            Ok(batch) => batch,
            Err(_) if has_citations => {
                let cited = extract_cited_held_citations(&resp);
                let retry_resp = retry_query_without_citations(
                    storage,
                    client,
                    "/documents/writer-projections/query",
                    body,
                    &cited,
                    held,
                )?;
                decode_document_writer_projections_batch(&retry_resp, chunk, held)?
            }
            Err(err) => return Err(err),
        };
        all.extend(batch.results);
        merge_used_citations(&mut used, batch.used_citations);
    }
    Ok(DecodedDocumentProjectionBatch {
        results: all,
        used_citations: used,
    })
}

fn retry_query_without_citations(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    endpoint: &str,
    mut body: Map<String, Value>,
    cited: &UsedHeldCitations,
    held: &mut HeldProjectionCitations,
) -> Result<Value, SyncError> {
    held.evict_or_clear(cited);
    let _ = body.remove("knownCitations");
    client.post_json_verified(storage, endpoint, Some(&Value::Object(body)), true)
}

fn merge_used_citations(dst: &mut UsedHeldCitations, src: UsedHeldCitations) {
    dst.bundle_hashes.extend(src.bundle_hashes);
    dst.kek_level_digests.extend(src.kek_level_digests);
    dst.directory_state_hashes
        .extend(src.directory_state_hashes);
}

fn fetch_key_log_pages(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    spec: &KeyLogSpec<'_>,
    after_key_epoch: Option<u32>,
    keyring_for_epoch: Option<u32>,
) -> Result<Vec<Value>, SyncError> {
    let mut cursor = after_key_epoch;
    let mut all_epochs = Vec::new();
    let mut last_epoch = after_key_epoch.unwrap_or(0);
    let mut keyrings_seen = 0_usize;

    for _ in 0..MAX_KEY_LOG_PAGES {
        let path = build_key_log_path(&spec.base_path, cursor, keyring_for_epoch);
        let resp = client.get_json_verified(storage, &path, true)?;
        let has_more = parse_key_log_page(
            spec,
            &resp,
            &mut last_epoch,
            &mut keyrings_seen,
            &mut all_epochs,
        )?;
        if !has_more {
            return Ok(all_epochs);
        }
        cursor = Some(last_epoch);
    }

    Err(SyncError::Protocol(format!(
        "{} pagination exceeded {MAX_KEY_LOG_PAGES} pages",
        spec.label
    )))
}

/// Fetches all pages of `GET /containers/{containerId}/kek-log`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, malformed page, or pagination overflow.
pub(crate) fn fetch_container_kek_log(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    container_id: &str,
    after_key_epoch: Option<u32>,
    keyring_for_epoch: Option<u32>,
) -> Result<Vec<Value>, SyncError> {
    validate_path_segment(container_id, "containerId")?;
    fetch_key_log_pages(
        storage,
        client,
        &KeyLogSpec {
            label: "container KEK log",
            base_path: format!("/containers/{container_id}/kek-log"),
            id_field: "containerId",
            expected_id: container_id,
            epoch_field: "containerKeyEpoch",
            keyring_field: "keyring",
            max_wraps: Some(MAX_CONTAINER_KEK_WRAPS_PER_EPOCH),
        },
        after_key_epoch,
        keyring_for_epoch,
    )
}

/// Fetches all pages of `GET /documents/{documentId}/dek-log`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, malformed page, or pagination overflow.
pub(crate) fn fetch_document_dek_log(
    storage: &mut (impl StoragePort + ?Sized),
    client: &mut SyncHttpClient<'_, impl HttpPort + ?Sized, impl ClockPort + ?Sized>,
    document_id: &str,
    after_key_epoch: Option<u32>,
    keyring_for_epoch: Option<u32>,
) -> Result<Vec<Value>, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    fetch_key_log_pages(
        storage,
        client,
        &KeyLogSpec {
            label: "document DEK log",
            base_path: format!("/documents/{document_id}/dek-log"),
            id_field: "documentId",
            expected_id: document_id,
            epoch_field: "contentKeyEpoch",
            keyring_field: "sealedKeyring",
            max_wraps: None,
        },
        after_key_epoch,
        keyring_for_epoch,
    )
}

fn deduplicate_non_empty(ids: &[String], label: &str) -> Result<Vec<String>, SyncError> {
    if ids.is_empty() {
        return Err(SyncError::Protocol(format!("{label} must not be empty")));
    }
    let mut seen = StringSet::new();
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if id.is_empty() {
            return Err(SyncError::Protocol(format!("{label} contains empty ID")));
        }
        if seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    Ok(out)
}
