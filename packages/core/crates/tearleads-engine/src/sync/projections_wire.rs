//! Batch response decoders for `POST /containers/writer-projections/query`
//! and `POST /documents/writer-projections/query`.
//!
//! Matches `packages/validators/src/response/writerProjectionQuery.ts` and
//! `writerProjectionWire.ts`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

pub use super::projections_citations::{
    DecodedContainerProjectionBatch, DecodedContainerProjectionItem,
    DecodedDocumentProjectionBatch, DecodedDocumentProjectionItem, HeldProjectionCitations,
    MAX_WRITER_PROJECTION_BATCH_ITEMS, MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS,
    MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS, ProjectionBatchFailure, UsedHeldCitations,
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
    compute_container_kek_level_digest, to_served_access_manifest_bundle,
};
use super::{SyncError, is_sha256_hex};

fn parse_batch_failure(val: &Value, label: &str) -> Result<ProjectionBatchFailure, SyncError> {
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

fn build_bundle_map(
    resp: &Value,
    held: &HeldProjectionCitations,
    used: &mut UsedHeldCitations,
) -> Result<BTreeMap<String, Value>, SyncError> {
    let bundles_obj = resp
        .get("bundles")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol("projection batch missing bundles object".to_owned()))?;
    let omitted = resp
        .get("omittedBundles")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("projection batch missing omittedBundles array".to_owned())
        })?;

    let mut by_hash = BTreeMap::new();
    for (hash, served) in bundles_obj {
        if !is_sha256_hex(hash) {
            return Err(SyncError::Protocol(format!(
                "projection bundle key is not valid sha256 hex: {hash}"
            )));
        }
        let completed = complete_served_access_manifest_bundle(served)?;
        if completed.get("manifestHash").and_then(Value::as_str) != Some(hash.as_str()) {
            return Err(SyncError::Protocol(
                "served bundle manifestHash disagrees with bundles map key".to_owned(),
            ));
        }
        let _ = by_hash.insert(hash.clone(), completed);
    }
    for entry in omitted {
        let hash = entry.as_str().ok_or_else(|| {
            SyncError::Protocol("omittedBundles entry must be a string".to_owned())
        })?;
        if by_hash.contains_key(hash) {
            return Err(SyncError::Protocol(
                "omittedBundles overlaps served bundles".to_owned(),
            ));
        }
        let held_bundle = held.bundles.get(hash).ok_or_else(|| {
            SyncError::Protocol(format!(
                "server omitted unheld manifest bundle citation {hash}"
            ))
        })?;
        if held_bundle.get("manifestHash").and_then(Value::as_str) != Some(hash) {
            return Err(SyncError::Protocol(format!(
                "held manifest bundle citation {hash} has mismatched manifestHash"
            )));
        }
        let completed = complete_served_access_manifest_bundle(held_bundle)?;
        used.bundle_hashes.insert(hash.to_owned());
        let _ = by_hash.insert(hash.to_owned(), completed);
    }
    Ok(by_hash)
}

fn resolve_bundle(by_hash: &BTreeMap<String, Value>, val: &Value) -> Result<Value, SyncError> {
    let hash = val.as_str().ok_or_else(|| {
        SyncError::Protocol("manifest reference must be a hash string".to_owned())
    })?;
    by_hash
        .get(hash)
        .cloned()
        .ok_or_else(|| SyncError::Protocol(format!("manifest {hash} is cited without a bundle")))
}

fn resolve_bundle_array(
    by_hash: &BTreeMap<String, Value>,
    val: &Value,
    label: &str,
) -> Result<Value, SyncError> {
    let arr = val
        .as_array()
        .ok_or_else(|| SyncError::Protocol(format!("{label} must be an array")))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        out.push(resolve_bundle(by_hash, item)?);
    }
    Ok(Value::Array(out))
}

fn decode_policy_evidence(
    resp: &Value,
    org_id: &str,
    held: &HeldProjectionCitations,
    used: &mut UsedHeldCitations,
) -> Result<Value, SyncError> {
    let map = resp
        .get("policyEvidenceByOrganization")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::Protocol("projection batch missing policyEvidenceByOrganization".to_owned())
        })?;
    let raw = map.get(org_id).and_then(Value::as_object).ok_or_else(|| {
        SyncError::Protocol(format!(
            "projection batch missing policyEvidence for organization {org_id}"
        ))
    })?;
    let mut decoded = raw.clone();
    if let Some(payloads) = raw.get("organizationPayloads").and_then(Value::as_array) {
        let mut filled = Vec::with_capacity(payloads.len());
        for entry in payloads {
            let entry_obj = entry.as_object().ok_or_else(|| {
                SyncError::Protocol("organizationPayloads entry must be an object".to_owned())
            })?;
            let mut copy = entry_obj.clone();
            if matches!(entry_obj.get("payload"), Some(Value::Null) | None) {
                let state_hash = entry_obj
                    .get("reference")
                    .and_then(|r| r.get("stateHash"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        SyncError::Protocol(
                            "omitted organizationPayload missing reference.stateHash".to_owned(),
                        )
                    })?;
                let held_payload = held.directories.get(state_hash).ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "server omitted unheld directory payload citation {state_hash}"
                    ))
                })?;
                used.directory_state_hashes.insert(state_hash.to_owned());
                copy.insert("payload".to_owned(), held_payload.clone());
            }
            filled.push(Value::Object(copy));
        }
        decoded.insert("organizationPayloads".to_owned(), Value::Array(filled));
    }
    Ok(Value::Object(decoded))
}

fn decode_keying_path(
    path_wire: &Value,
    by_hash: &BTreeMap<String, Value>,
    held: &HeldProjectionCitations,
    used: &mut UsedHeldCitations,
) -> Result<Value, SyncError> {
    let obj = path_wire
        .as_object()
        .ok_or_else(|| SyncError::Protocol("container keying path must be an object".to_owned()))?;
    let path_arr = obj
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("container keying path missing non-empty path".to_owned())
        })?;
    let keks_arr = obj
        .get("containerKeks")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("container keying path missing containerKeks".to_owned())
        })?;
    if path_arr.len() != keks_arr.len() {
        return Err(SyncError::Protocol(
            "container KEK count must match manifest path length".to_owned(),
        ));
    }
    let decoded_path = resolve_bundle_array(by_hash, &Value::Array(path_arr.clone()), "path")?;
    let mut decoded_keks = Vec::with_capacity(keks_arr.len());
    for kek in keks_arr {
        let kek_obj = kek.as_object().ok_or_else(|| {
            SyncError::Protocol("containerKeks entry must be an object".to_owned())
        })?;
        let history_refs = kek_obj.get("containerManifestHistory").ok_or_else(|| {
            SyncError::Protocol("KEK level missing containerManifestHistory".to_owned())
        })?;
        let history_decoded =
            resolve_bundle_array(by_hash, history_refs, "containerManifestHistory")?;
        let mut level = if let Some(digest) = kek_obj.get("levelDigest").and_then(Value::as_str) {
            if kek_obj.len() != 2 {
                return Err(SyncError::Protocol(
                    "cited KEK level must contain only levelDigest and containerManifestHistory"
                        .to_owned(),
                ));
            }
            let held_level = held
                .kek_levels
                .get(digest)
                .and_then(Value::as_object)
                .ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "server cited unheld container KEK level digest {digest}"
                    ))
                })?;
            used.kek_level_digests.insert(digest.to_owned());
            held_level.clone()
        } else {
            kek_obj.clone()
        };
        level.insert("containerManifestHistory".to_owned(), history_decoded);
        decoded_keks.push(Value::Object(level));
    }

    let mut out = obj.clone();
    out.insert("path".to_owned(), decoded_path);
    out.insert("containerKeks".to_owned(), Value::Array(decoded_keks));
    Ok(Value::Object(out))
}

fn decode_doc_manifest_fields(
    doc_obj: &Map<String, Value>,
    by_hash: &BTreeMap<String, Value>,
) -> Result<Map<String, Value>, SyncError> {
    let mut out = doc_obj.clone();
    let doc_manifest = doc_obj.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentManifest".to_owned())
    })?;
    out.insert(
        "documentManifest".to_owned(),
        resolve_bundle(by_hash, doc_manifest)?,
    );
    for field in [
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        let arr = doc_obj
            .get(field)
            .ok_or_else(|| SyncError::Protocol(format!("document projection missing {field}")))?;
        out.insert(field.to_owned(), resolve_bundle_array(by_hash, arr, field)?);
    }
    let dep_paths = doc_obj
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol(
                "document projection missing documentManifestContainerPaths".to_owned(),
            )
        })?;
    let mut decoded_dep_paths = Vec::with_capacity(dep_paths.len());
    for path in dep_paths {
        decoded_dep_paths.push(resolve_bundle_array(
            by_hash,
            path,
            "documentManifestContainerPaths[]",
        )?);
    }
    out.insert(
        "documentManifestContainerPaths".to_owned(),
        Value::Array(decoded_dep_paths),
    );
    Ok(out)
}

fn parse_unique_item_id(
    obj: &Map<String, Value>,
    field: &str,
    label: &str,
    seen: &mut BTreeSet<String>,
) -> Result<String, SyncError> {
    let id = obj
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} result missing {field}")))?
        .to_owned();
    if !seen.insert(id.clone()) {
        return Err(SyncError::Protocol(format!(
            "duplicate {field} in {label} batch: {id}"
        )));
    }
    Ok(id)
}

fn parse_batch_results<'a>(resp: &'a Value, label: &str) -> Result<&'a [Value], SyncError> {
    resp.get("results")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .filter(|a| !a.is_empty() && a.len() <= MAX_WRITER_PROJECTION_BATCH_ITEMS)
        .ok_or_else(|| {
            SyncError::Protocol(format!("{label} batch missing bounded non-empty results"))
        })
}

/// Decodes a `POST /containers/writer-projections/query` wire response into full
/// verified-shape projection objects, enforcing uniqueness, ID consistency,
/// bundle completion, and strict held-citation lookup.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on malformed response or unheld citation.
pub fn decode_container_writer_projections_batch(
    resp: &Value,
    held: &HeldProjectionCitations,
) -> Result<DecodedContainerProjectionBatch, SyncError> {
    let mut used = UsedHeldCitations::default();
    let by_hash = build_bundle_map(resp, held, &mut used)?;
    let results = parse_batch_results(resp, "container projection")?;
    let mut seen = BTreeSet::new();
    let mut decoded = Vec::with_capacity(results.len());
    for item in results {
        let obj = item.as_object().ok_or_else(|| {
            SyncError::Protocol("container projection result must be an object".to_owned())
        })?;
        let container_id =
            parse_unique_item_id(obj, "containerId", "container projection", &mut seen)?;
        if let Some(fail_val) = obj.get("failure") {
            decoded.push(DecodedContainerProjectionItem::Failure {
                container_id,
                failure: parse_batch_failure(fail_val, "container projection")?,
            });
            continue;
        }
        let proj_wire = obj.get("projection").ok_or_else(|| {
            SyncError::Protocol("container projection result missing projection".to_owned())
        })?;
        if proj_wire.get("containerId").and_then(Value::as_str) != Some(container_id.as_str()) {
            return Err(SyncError::Protocol(
                "projection.containerId disagrees with result containerId".to_owned(),
            ));
        }
        let org_id = req_non_empty_str(proj_wire, "organizationId", "container projection")?;
        let mut proj = decode_keying_path(proj_wire, &by_hash, held, &mut used)?;
        let policy_evidence = decode_policy_evidence(resp, org_id, held, &mut used)?;
        if let Some(proj_obj) = proj.as_object_mut() {
            proj_obj.insert("policyEvidence".to_owned(), policy_evidence);
        }
        if obj.contains_key("metadataDocument") && obj.contains_key("metadataDocumentFailure") {
            return Err(SyncError::Protocol(
                "result cannot carry both metadataDocument and metadataDocumentFailure".to_owned(),
            ));
        }
        let metadata_document = match obj.get("metadataDocument").and_then(Value::as_object) {
            Some(meta_obj) => Some(Value::Object(decode_doc_manifest_fields(
                meta_obj, &by_hash,
            )?)),
            None => None,
        };
        let metadata_document_failure = match obj.get("metadataDocumentFailure") {
            Some(fail) => Some(parse_batch_failure(fail, "metadata document")?),
            None => None,
        };
        decoded.push(DecodedContainerProjectionItem::Projection {
            container_id,
            projection: proj,
            metadata_document,
            metadata_document_failure,
        });
    }
    Ok(DecodedContainerProjectionBatch {
        results: decoded,
        used_citations: used,
    })
}

/// Decodes a `POST /documents/writer-projections/query` wire response into full
/// verified-shape document projection objects.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on malformed response or unheld citation.
pub fn decode_document_writer_projections_batch(
    resp: &Value,
    held: &HeldProjectionCitations,
) -> Result<DecodedDocumentProjectionBatch, SyncError> {
    let mut used = UsedHeldCitations::default();
    let by_hash = build_bundle_map(resp, held, &mut used)?;
    let results = parse_batch_results(resp, "document projection")?;
    let mut seen = BTreeSet::new();
    let mut decoded = Vec::with_capacity(results.len());
    for item in results {
        let obj = item.as_object().ok_or_else(|| {
            SyncError::Protocol("document projection result must be an object".to_owned())
        })?;
        let document_id =
            parse_unique_item_id(obj, "documentId", "document projection", &mut seen)?;
        if let Some(fail_val) = obj.get("failure") {
            decoded.push(DecodedDocumentProjectionItem::Failure {
                document_id,
                failure: parse_batch_failure(fail_val, "document projection")?,
            });
            continue;
        }
        let proj_val = obj.get("projection").ok_or_else(|| {
            SyncError::Protocol("document projection result missing projection".to_owned())
        })?;
        let proj_obj = proj_val.as_object().ok_or_else(|| {
            SyncError::Protocol("document projection must be an object".to_owned())
        })?;
        if proj_obj.get("documentId").and_then(Value::as_str) != Some(document_id.as_str()) {
            return Err(SyncError::Protocol(
                "projection.documentId disagrees with result documentId".to_owned(),
            ));
        }
        let org_id = req_non_empty_str(proj_val, "organizationId", "document projection")?;
        let mut out = decode_doc_manifest_fields(proj_obj, &by_hash)?;
        let auth_paths = proj_obj
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol(
                    "document projection missing non-empty authorizingContainerPaths".to_owned(),
                )
            })?;
        let mut decoded_auth = Vec::with_capacity(auth_paths.len());
        for path_wire in auth_paths {
            decoded_auth.push(decode_keying_path(path_wire, &by_hash, held, &mut used)?);
        }
        out.insert(
            "authorizingContainerPaths".to_owned(),
            Value::Array(decoded_auth),
        );
        if let Some(pub_paths) = proj_obj
            .get("linkedContainerPublicPaths")
            .and_then(Value::as_array)
        {
            out.insert(
                "linkedContainerPublicPaths".to_owned(),
                decode_public_paths(&by_hash, pub_paths)?,
            );
        }
        out.insert(
            "policyEvidence".to_owned(),
            decode_policy_evidence(resp, org_id, held, &mut used)?,
        );
        decoded.push(DecodedDocumentProjectionItem::Projection {
            document_id,
            projection: Value::Object(out),
        });
    }
    Ok(DecodedDocumentProjectionBatch {
        results: decoded,
        used_citations: used,
    })
}

fn req_non_empty_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

fn decode_public_paths(
    by_hash: &BTreeMap<String, Value>,
    pub_paths: &[Value],
) -> Result<Value, SyncError> {
    let mut out = Vec::with_capacity(pub_paths.len());
    for entry in pub_paths {
        let entry_obj = entry.as_object().ok_or_else(|| {
            SyncError::Protocol("linkedContainerPublicPaths entry must be an object".to_owned())
        })?;
        let mut copy = entry_obj.clone();
        let path_val = entry_obj.get("path").ok_or_else(|| {
            SyncError::Protocol("linkedContainerPublicPaths entry missing path".to_owned())
        })?;
        copy.insert(
            "path".to_owned(),
            resolve_bundle_array(by_hash, path_val, "linkedContainerPublicPaths[].path")?,
        );
        out.push(Value::Object(copy));
    }
    Ok(Value::Array(out))
}
