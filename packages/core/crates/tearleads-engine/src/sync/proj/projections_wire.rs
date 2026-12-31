//! Batch response decoders for `POST /containers/writer-projections/query`
//! and `POST /documents/writer-projections/query`.
//!
//! Matches `packages/validators/src/response/writerProjectionQuery.ts` and
//! `writerProjectionWire.ts`.

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Map, Value};

use crate::sync::placements::held_placements::KNOWN_HOLDS;
use crate::sync::proj::projections_bundle_parse::{parse_batch_failure, req_non_empty_str};
pub use crate::sync::proj::projections_citations::{
    DecodedContainerProjectionBatch, DecodedContainerProjectionItem,
    DecodedDocumentProjectionBatch, DecodedDocumentProjectionItem, HeldProjectionCitations,
    MAX_WRITER_PROJECTION_BATCH_ITEMS, MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS,
    MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS, ProjectionBatchFailure, UsedHeldCitations,
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
    compute_container_kek_level_digest, to_served_access_manifest_bundle,
};
use crate::sync::proj::projections_citations::{expected_id_set, parse_expected_item_id};
use crate::sync::projections::deletion::decode_deletion;
use crate::sync::{SyncError, is_sha256_hex};

fn build_bundle_map(
    resp: &Value,
    held: &HeldProjectionCitations,
    used: &mut UsedHeldCitations,
) -> Result<BTreeMap<String, Value>, SyncError> {
    let bundles_obj = resp
        .get("bundles")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("projection batch missing bundles object"))?;
    let omitted = resp
        .get("omittedBundles")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("projection batch missing omittedBundles array"))?;

    let mut by_hash = BTreeMap::new();
    for (hash, served) in bundles_obj {
        if !is_sha256_hex(hash) {
            return Err(SyncError::Protocol(format!(
                "projection bundle key is not valid sha256 hex: {hash}"
            )));
        }
        let completed = complete_served_access_manifest_bundle(served)?;
        if completed.get("manifestHash").and_then(Value::as_str) != Some(hash.as_str()) {
            return Err(SyncError::protocol(
                "served bundle manifestHash disagrees with bundles map key",
            ));
        }
        let _ = by_hash.insert(hash.clone(), completed);
    }
    for entry in omitted {
        let hash = entry
            .as_str()
            .ok_or_else(|| SyncError::protocol("omittedBundles entry must be a string"))?;
        if by_hash.contains_key(hash) {
            return Err(SyncError::protocol(
                "omittedBundles overlaps served bundles",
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
    let hash = val
        .as_str()
        .ok_or_else(|| SyncError::protocol("manifest reference must be a hash string"))?;
    by_hash
        .get(hash)
        .cloned()
        .ok_or_else(|| SyncError::Protocol(format!("manifest {hash} is cited without a bundle")))
}

pub(in crate::sync) fn resolve_bundle_array(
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

pub(in crate::sync) fn decode_policy_evidence(
    resp: &Value,
    org_id: &str,
    held: &HeldProjectionCitations,
    used: &mut UsedHeldCitations,
) -> Result<Value, SyncError> {
    let map = resp
        .get("policyEvidenceByOrganization")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::protocol("projection batch missing policyEvidenceByOrganization")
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
                SyncError::protocol("organizationPayloads entry must be an object")
            })?;
            let mut copy = entry_obj.clone();
            if matches!(entry_obj.get("payload"), Some(Value::Null) | None) {
                let state_hash = entry_obj
                    .get("reference")
                    .and_then(|r| r.get("stateHash"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        SyncError::protocol(
                            "omitted organizationPayload missing reference.stateHash",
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
        .ok_or_else(|| SyncError::protocol("container keying path must be an object"))?;
    let path_arr = obj
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container keying path missing non-empty path"))?;
    let keks_arr = obj
        .get("containerKeks")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("container keying path missing containerKeks"))?;
    if path_arr.len() != keks_arr.len() {
        return Err(SyncError::protocol(
            "container KEK count must match manifest path length",
        ));
    }
    let decoded_path = resolve_bundle_array(by_hash, &Value::Array(path_arr.clone()), "path")?;
    let mut decoded_keks = Vec::with_capacity(keks_arr.len());
    for kek in keks_arr {
        let kek_obj = kek
            .as_object()
            .ok_or_else(|| SyncError::protocol("containerKeks entry must be an object"))?;
        let history_refs = kek_obj
            .get("containerManifestHistory")
            .ok_or_else(|| SyncError::protocol("KEK level missing containerManifestHistory"))?;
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
    // Only document projections carry `documentManifest`; strip any server-injected
    // copy on container projections so container verification never reads document fields.
    let _ = out.remove("documentManifest");
    out.insert("path".to_owned(), decoded_path);
    out.insert("containerKeks".to_owned(), Value::Array(decoded_keks));
    Ok(Value::Object(out))
}

fn decode_doc_manifest_fields(
    doc_obj: &Map<String, Value>,
    by_hash: &BTreeMap<String, Value>,
) -> Result<Map<String, Value>, SyncError> {
    let mut out = doc_obj.clone();
    // This device notes there what the head answers.
    let _ = out.remove(KNOWN_HOLDS);
    let doc_manifest = doc_obj
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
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
            SyncError::protocol("document projection missing documentManifestContainerPaths")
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
    expected_container_ids: &[String],
    held: &HeldProjectionCitations,
) -> Result<DecodedContainerProjectionBatch, SyncError> {
    let expected = expected_id_set(expected_container_ids, "container projection")?;
    let mut used = UsedHeldCitations::default();
    let by_hash = build_bundle_map(resp, held, &mut used)?;
    let results = parse_batch_results(resp, "container projection")?;
    let mut seen = StringSet::new();
    let mut decoded = Vec::with_capacity(results.len());
    for item in results {
        let obj = item
            .as_object()
            .ok_or_else(|| SyncError::protocol("container projection result must be an object"))?;
        let container_id = parse_expected_item_id(
            obj,
            "containerId",
            "container projection",
            &expected,
            &mut seen,
        )?;
        if let Some(fail_val) = obj.get("failure") {
            let deletion = obj.get("deletion").map(|proof| {
                decode_deletion(&container_id, proof, resp, &by_hash, held, &mut used)
            });
            decoded.push(DecodedContainerProjectionItem::Failure {
                deletion: deletion.transpose()?,
                container_id,
                failure: parse_batch_failure(fail_val, "container projection")?,
            });
            continue;
        }
        let proj_wire = obj
            .get("projection")
            .ok_or_else(|| SyncError::protocol("container projection result missing projection"))?;
        if proj_wire.get("containerId").and_then(Value::as_str) != Some(container_id.as_str()) {
            return Err(SyncError::protocol(
                "projection.containerId disagrees with result containerId",
            ));
        }
        let org_id = req_non_empty_str(proj_wire, "organizationId", "container projection")?;
        let mut proj = decode_keying_path(proj_wire, &by_hash, held, &mut used)?;
        let policy_evidence = decode_policy_evidence(resp, org_id, held, &mut used)?;
        if let Some(proj_obj) = proj.as_object_mut() {
            proj_obj.insert("policyEvidence".to_owned(), policy_evidence);
        }
        if obj.contains_key("metadataDocument") && obj.contains_key("metadataDocumentFailure") {
            return Err(SyncError::protocol(
                "result cannot carry both metadataDocument and metadataDocumentFailure",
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
    if seen.len() != expected.len() {
        return Err(SyncError::protocol(
            "container projection batch omitted requested containerIds",
        ));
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
    expected_document_ids: &[String],
    held: &HeldProjectionCitations,
) -> Result<DecodedDocumentProjectionBatch, SyncError> {
    let expected = expected_id_set(expected_document_ids, "document projection")?;
    let mut used = UsedHeldCitations::default();
    let by_hash = build_bundle_map(resp, held, &mut used)?;
    let results = parse_batch_results(resp, "document projection")?;
    let mut seen = StringSet::new();
    let mut decoded = Vec::with_capacity(results.len());
    for item in results {
        let obj = item
            .as_object()
            .ok_or_else(|| SyncError::protocol("document projection result must be an object"))?;
        let document_id = parse_expected_item_id(
            obj,
            "documentId",
            "document projection",
            &expected,
            &mut seen,
        )?;
        if let Some(fail_val) = obj.get("failure") {
            decoded.push(DecodedDocumentProjectionItem::Failure {
                document_id,
                failure: parse_batch_failure(fail_val, "document projection")?,
            });
            continue;
        }
        let proj_val = obj
            .get("projection")
            .ok_or_else(|| SyncError::protocol("document projection result missing projection"))?;
        let proj_obj = proj_val
            .as_object()
            .ok_or_else(|| SyncError::protocol("document projection must be an object"))?;
        if proj_obj.get("documentId").and_then(Value::as_str) != Some(document_id.as_str()) {
            return Err(SyncError::protocol(
                "projection.documentId disagrees with result documentId",
            ));
        }
        let org_id = req_non_empty_str(proj_val, "organizationId", "document projection")?;
        let mut out = decode_doc_manifest_fields(proj_obj, &by_hash)?;
        let auth_paths = proj_obj
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::protocol(
                    "document projection missing non-empty authorizingContainerPaths",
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
    if seen.len() != expected.len() {
        return Err(SyncError::protocol(
            "document projection batch omitted requested documentIds",
        ));
    }
    Ok(DecodedDocumentProjectionBatch {
        results: decoded,
        used_citations: used,
    })
}

fn decode_public_paths(
    by_hash: &BTreeMap<String, Value>,
    pub_paths: &[Value],
) -> Result<Value, SyncError> {
    let mut out = Vec::with_capacity(pub_paths.len());
    for entry in pub_paths {
        let entry_obj = entry.as_object().ok_or_else(|| {
            SyncError::protocol("linkedContainerPublicPaths entry must be an object")
        })?;
        let mut copy = entry_obj.clone();
        let path_val = entry_obj
            .get("path")
            .ok_or_else(|| SyncError::protocol("linkedContainerPublicPaths entry missing path"))?;
        copy.insert(
            "path".to_owned(),
            resolve_bundle_array(by_hash, path_val, "linkedContainerPublicPaths[].path")?,
        );
        out.push(Value::Object(copy));
    }
    Ok(Value::Array(out))
}
