//! Wire JSON parsers for access-manifest bundles, signed document content-key
//! bundles, writer-projection batch failure records, and held-citation eviction.

use serde_json::Value;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::ids::{DocumentId, ManifestHash};
use crate::sync::proj::projections_citations::{
    HeldProjectionCitations, ProjectionBatchFailure, UsedHeldCitations,
};

/// Parsed wire slices extracted from a completed container or document access-manifest
/// bundle prior to `tearleads-core::keying` cryptographic verification.
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessManifestBundleParts<'a> {
    /// Signed `event.event` JSON artifact for `tearleads-core::keying`.
    pub(crate) raw_event: &'a Value,
    /// Signed `event.body` JSON artifact for `tearleads-core::keying`.
    pub(crate) raw_body: &'a Value,
    /// Signed `manifest` JSON artifact for `tearleads-core::keying`.
    pub(crate) raw_manifest: &'a Value,
    /// Claimed 64-hex `manifestHash`.
    pub(crate) expected_manifest_hash: ManifestHash<'a>,
}

/// Parsed wire fields of a `DocumentContentKeyBundleResponse` prior to
/// `tearleads-core::keying::document::verify_document_content_key_bundle`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct DocumentContentKeyBundleWire<'a> {
    /// Target server document ID.
    pub(crate) document_id: DocumentId<'a>,
    /// Positive content-key epoch (`>= 1`).
    pub(crate) content_key_epoch: u32,
    /// Claimed 64-hex `contentKeyCommitment`.
    pub(crate) content_key_commitment: &'a str,
    /// Claimed 64-hex `linkSetManifestHash`.
    pub(crate) link_set_manifest_hash: ManifestHash<'a>,
    /// Raw `signedBundle` JSON object for `tearleads-core::keying`.
    pub(crate) signed_bundle: &'a Value,
    /// Optional raw `predecessorBridge` JSON object for `tearleads-core::keying`.
    pub(crate) predecessor_bridge: Option<&'a Value>,
    /// Optional raw `sealedKeyring` JSON object for `tearleads-core::keying`.
    pub(crate) sealed_keyring: Option<&'a Value>,
}

/// Extracts required event, body, manifest, and `manifestHash` parts from a
/// completed access-manifest bundle JSON object.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any required bundle field is absent.
pub(crate) fn parse_access_manifest_bundle_parts<'a>(
    bundle: &'a Value,
    label: &str,
) -> Result<AccessManifestBundleParts<'a>, SyncError> {
    let event_bundle = bundle
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event object")))?;
    let raw_event = event_bundle
        .get("event")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.event")))?;
    let raw_body = event_bundle
        .get("body")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.body")))?;
    let raw_manifest = bundle
        .get("manifest")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing manifest")))?;
    let expected_hash = bundle
        .get("manifestHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing manifestHash")))?;
    Ok(AccessManifestBundleParts {
        raw_event,
        raw_body,
        raw_manifest,
        expected_manifest_hash: ManifestHash::new(expected_hash),
    })
}

/// Parses a `DocumentContentKeyBundleResponse` JSON object into typed header
/// fields plus raw signed artifacts for `tearleads-core::keying`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if required fields are missing or out of range.
pub(crate) fn parse_document_content_key_bundle_wire(
    bundle_response: &Value,
) -> Result<DocumentContentKeyBundleWire<'_>, SyncError> {
    let obj = bundle_response
        .as_object()
        .ok_or_else(|| SyncError::protocol("contentKeyBundle response must be a JSON object"))?;
    let document_id = req_non_empty_str(bundle_response, "documentId", "contentKeyBundle")?;
    let epoch_u64 = obj
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing positive contentKeyEpoch"))?;
    let content_key_epoch =
        u32::try_from(epoch_u64).map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;
    let content_key_commitment = obj
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing contentKeyCommitment"))?;
    let link_set_hash = obj
        .get("linkSetManifestHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing linkSetManifestHash"))?;
    let signed_bundle = obj
        .get("signedBundle")
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing signedBundle"))?;
    Ok(DocumentContentKeyBundleWire {
        document_id: DocumentId::new(document_id),
        content_key_epoch,
        content_key_commitment,
        link_set_manifest_hash: ManifestHash::new(link_set_hash),
        signed_bundle,
        predecessor_bridge: obj.get("predecessorBridge"),
        sealed_keyring: obj.get("sealedKeyring"),
    })
}

/// Parses a structured per-item failure (`403` / `404` / `409`) inside a
/// writer-projection batch response.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on invalid failure shape or unsupported status.
pub(in crate::sync) fn parse_batch_failure(
    val: &Value,
    label: &str,
) -> Result<ProjectionBatchFailure, SyncError> {
    let obj = val
        .as_object()
        .ok_or_else(|| SyncError::Protocol(format!("{label} failure must be an object")))?;
    let status_u64 = obj
        .get("status")
        .and_then(Value::as_u64)
        .filter(|s| matches!(s, 403 | 404 | 409))
        .ok_or_else(|| SyncError::Protocol(format!("{label} failure has invalid status")))?;
    let status = u16::try_from(status_u64)
        .map_err(|_| SyncError::Protocol(format!("{label} failure status overflow")))?;
    let error = obj
        .get("error")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} failure missing error")))?
        .to_owned();
    let code = obj.get("code").and_then(Value::as_str).map(str::to_owned);
    Ok(ProjectionBatchFailure {
        status,
        code,
        error,
    })
}

/// Extracts a required non-empty string field from a wire JSON object.
#[inline(never)]
pub(in crate::sync) fn req_non_empty_str<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

/// Evicts any held citations referenced by a failed projection batch response,
/// or clears the held cache if no specific citations were parsed.
pub(in crate::sync) fn evict_cited_or_clear(resp: &Value, held: &mut HeldProjectionCitations) {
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
