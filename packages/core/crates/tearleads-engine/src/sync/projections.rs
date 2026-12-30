//! Batched writer-projection fetching (`POST /containers/writer-projections/query`
//! and `POST /documents/writer-projections/query`) and KEK/DEK log pagination
//! (`GET /containers/{id}/kek-log`, `GET /documents/{id}/dek-log`).

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::http::SyncHttpClient;
pub use super::projections_logs::{
    RecoveredContainerKeks, RecoveredDocumentDeks, recover_container_kek_epochs,
    recover_document_dek_epochs, unwrap_document_dek_from_targets,
};
pub use super::projections_verify::{
    ContainerBundleVerificationContext, DocumentBundleVerificationContext,
    VerifiedContainerManifestSummary, VerifiedDocumentKeyBundleSummary,
    VerifiedDocumentManifestSummary, verify_container_manifest_bundle,
    verify_document_link_set_bundle, verify_signed_document_content_key_bundle,
};
use super::projections_wire::{
    DecodedContainerProjectionBatch, DecodedDocumentProjectionBatch, HeldProjectionCitations,
    MAX_WRITER_PROJECTION_BATCH_ITEMS, UsedHeldCitations,
    decode_container_writer_projections_batch, decode_document_writer_projections_batch,
};
use super::{SyncError, validate_path_segment};

/// The signed proofs that containers were deleted.
pub mod deletion;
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
                evict_cited_or_clear(&resp, held);
                let _ = body.remove("knownCitations");
                let retry_resp = client.post_json_verified(
                    storage,
                    "/containers/writer-projections/query",
                    Some(&Value::Object(body)),
                    true,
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
                evict_cited_or_clear(&resp, held);
                let _ = body.remove("knownCitations");
                let retry_resp = client.post_json_verified(
                    storage,
                    "/documents/writer-projections/query",
                    Some(&Value::Object(body)),
                    true,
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

fn merge_used_citations(dst: &mut UsedHeldCitations, src: UsedHeldCitations) {
    dst.bundle_hashes.extend(src.bundle_hashes);
    dst.kek_level_digests.extend(src.kek_level_digests);
    dst.directory_state_hashes
        .extend(src.directory_state_hashes);
}

pub(super) fn evict_cited_or_clear(resp: &Value, held: &mut HeldProjectionCitations) {
    let mut cited = UsedHeldCitations::default();
    if let Some(omitted) = resp.get("omittedBundles").and_then(Value::as_array) {
        for h in omitted.iter().filter_map(Value::as_str) {
            let _ = cited.bundle_hashes.insert(h.to_owned());
        }
    }
    if let Some(by_org) = resp
        .get("policyEvidenceByOrganization")
        .and_then(Value::as_object)
    {
        for org_ev in by_org.values() {
            if let Some(payloads) = org_ev.get("organizationPayloads").and_then(Value::as_array) {
                for entry in payloads {
                    if entry.get("payload").is_some_and(Value::is_null)
                        && let Some(sh) = entry
                            .get("reference")
                            .and_then(|r| r.get("stateHash"))
                            .and_then(Value::as_str)
                    {
                        let _ = cited.directory_state_hashes.insert(sh.to_owned());
                    }
                }
            }
        }
    }
    collect_kek_level_digests(resp, &mut cited.kek_level_digests);
    if cited.bundle_hashes.is_empty()
        && cited.kek_level_digests.is_empty()
        && cited.directory_state_hashes.is_empty()
    {
        held.bundles.clear();
        held.kek_levels.clear();
        held.directories.clear();
    } else {
        held.evict_used(&cited);
    }
}

fn collect_kek_level_digests(resp: &Value, out: &mut StringSet) {
    let Some(results) = resp.get("results").and_then(Value::as_array) else {
        return;
    };
    let collect_keks = |obj: &Value, out: &mut StringSet| {
        if let Some(keks) = obj.get("containerKeks").and_then(Value::as_array) {
            for kek in keks {
                if let Some(d) = kek.get("levelDigest").and_then(Value::as_str) {
                    let _ = out.insert(d.to_owned());
                }
            }
        }
    };
    for item in results {
        if let Some(proj) = item.get("projection") {
            collect_keks(proj, out);
            if let Some(auth_paths) = proj
                .get("authorizingContainerPaths")
                .and_then(Value::as_array)
            {
                for path in auth_paths {
                    collect_keks(path, out);
                }
            }
        }
    }
}

pub(super) struct KeyLogSpec<'a> {
    pub(super) label: &'a str,
    pub(super) base_path: String,
    pub(super) id_field: &'a str,
    pub(super) expected_id: &'a str,
    pub(super) epoch_field: &'a str,
    pub(super) keyring_field: &'a str,
    pub(super) max_wraps: Option<usize>,
}

pub(super) fn build_key_log_path(
    base_path: &str,
    after_key_epoch: Option<u32>,
    keyring_for_epoch: Option<u32>,
) -> String {
    let mut params = Vec::new();
    if let Some(after) = after_key_epoch {
        params.push(format!("afterKeyEpoch={after}"));
    }
    if let Some(kr) = keyring_for_epoch {
        params.push(format!("keyringForEpoch={kr}"));
    }
    if params.is_empty() {
        base_path.to_owned()
    } else {
        format!("{base_path}?{}", params.join("&"))
    }
}

pub(super) fn parse_key_log_page(
    spec: &KeyLogSpec<'_>,
    resp: &Value,
    last_epoch: &mut u32,
    keyrings_seen: &mut usize,
    all_epochs: &mut Vec<Value>,
) -> Result<bool, SyncError> {
    if resp.get(spec.id_field).and_then(Value::as_str) != Some(spec.expected_id) {
        return Err(SyncError::Protocol(format!(
            "{} response {} mismatch",
            spec.label, spec.id_field
        )));
    }
    let epochs = resp
        .get("epochs")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("{} missing epochs", spec.label)))?;
    if epochs.len() > KEY_LOG_PAGE_LIMIT {
        return Err(SyncError::Protocol(format!(
            "{} page exceeds limit",
            spec.label
        )));
    }
    for entry in epochs {
        let raw_ep = entry
            .get(spec.epoch_field)
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                SyncError::Protocol(format!("{} missing {}", spec.label, spec.epoch_field))
            })?;
        let ep = u32::try_from(raw_ep)
            .map_err(|_| SyncError::Protocol(format!("{} epoch exceeds u32", spec.label)))?;
        if ep == 0 || ep <= *last_epoch {
            return Err(SyncError::Protocol(format!(
                "{} epochs must be strictly increasing",
                spec.label
            )));
        }
        if entry.get(spec.keyring_field).is_some_and(|v| !v.is_null()) {
            *keyrings_seen += 1;
        }
        if let Some(limit) = spec.max_wraps
            && let Some(wraps) = entry.get("wraps").and_then(Value::as_array)
            && wraps.len() > limit
        {
            return Err(SyncError::Protocol(format!(
                "{} epoch exceeds max wraps ({limit})",
                spec.label
            )));
        }
        *last_epoch = ep;
        all_epochs.push(entry.clone());
    }
    if *keyrings_seen > 1 {
        return Err(SyncError::Protocol(format!(
            "{} contains more than one keyring across pages",
            spec.label
        )));
    }
    let has_more = resp
        .get("hasMore")
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::Protocol(format!("{} missing hasMore", spec.label)))?;
    if !has_more {
        return Ok(false);
    }
    if epochs.is_empty() {
        return Err(SyncError::Protocol(format!(
            "{} returned hasMore: true with empty page",
            spec.label
        )));
    }
    Ok(true)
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
pub fn fetch_container_kek_log(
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
pub fn fetch_document_dek_log(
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

/// Indexes decoded manifest bundles by their `manifestHash` field.
#[must_use]
pub fn index_bundles_by_hash(bundles: &[Value]) -> tearleads_core::canonical::StringMap<&Value> {
    let mut map = tearleads_core::canonical::StringMap::new();
    for bundle in bundles {
        if let Some(hash) = bundle.get("manifestHash").and_then(Value::as_str) {
            let _ = map.insert(hash.to_owned(), bundle);
        }
    }
    map
}
