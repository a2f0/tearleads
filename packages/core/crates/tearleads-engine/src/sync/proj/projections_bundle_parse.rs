//! Wire JSON parsers for access-manifest bundles, signed document content-key
//! bundles, writer-projection batch failure records, and held-citation eviction.

use serde_json::Value;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::ids::{DocumentId, ManifestHash};
use crate::sync::proj::projections_citations::{ProjectionBatchFailure, UsedHeldCitations};
use crate::sync::transport::fields_parse::{req_epoch, req_str, req_value};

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
    let event = req_value(bundle, "event", label)?;
    let event_label = "access event";
    Ok(AccessManifestBundleParts {
        raw_event: req_value(event, "event", event_label)?,
        raw_body: req_value(event, "body", event_label)?,
        raw_manifest: req_value(bundle, "manifest", label)?,
        expected_manifest_hash: ManifestHash::new(req_str(bundle, "manifestHash", label)?),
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
    const BUNDLE: &str = "contentKeyBundle";
    let text = |field: &str| req_str(bundle_response, field, BUNDLE);
    Ok(DocumentContentKeyBundleWire {
        document_id: DocumentId::new(text("documentId")?),
        content_key_epoch: req_epoch(bundle_response, "contentKeyEpoch", BUNDLE)?,
        content_key_commitment: text("contentKeyCommitment")?,
        link_set_manifest_hash: ManifestHash::new(text("linkSetManifestHash")?),
        signed_bundle: req_value(bundle_response, "signedBundle", BUNDLE)?,
        predecessor_bridge: bundle_response.get("predecessorBridge"),
        sealed_keyring: bundle_response.get("sealedKeyring"),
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
    let label = format!("{label} failure");
    let status = val.get("status").and_then(Value::as_u64);
    let status = status
        .and_then(|status| u16::try_from(status).ok())
        .filter(|status| matches!(status, 403 | 404 | 409))
        .ok_or_else(|| SyncError::Protocol(format!("{label} has invalid status")))?;
    Ok(ProjectionBatchFailure {
        status,
        code: val.get("code").and_then(Value::as_str).map(str::to_owned),
        error: req_str(val, "error", &label)?.to_owned(),
    })
}

/// Extracts all held citation identifiers referenced by a projection batch
/// response so callers can evict cited entries on decode failure.
pub(in crate::sync) fn extract_cited_held_citations(resp: &Value) -> UsedHeldCitations {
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
    cited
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
