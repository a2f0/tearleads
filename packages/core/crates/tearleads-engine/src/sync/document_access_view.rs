//! Summary projection and attachment verification incident mapping for
//! [`super::ReadDocumentAccessStepMachine`].

use serde_json::Value;
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::super::SyncError;
use super::super::super::attachments::BlobAttachmentSummaryWire;
use super::super::super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::super::super::document_stale_heal_support::verified_targets;
use super::super::super::signed_places::list;

pub(super) fn is_keying_incident(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Keying(_) | SyncError::Repo(RepoError::FalseGroupPolicy(_))
    )
}

pub(super) fn is_document_unavailable_code(code: Option<&str>) -> bool {
    matches!(
        code,
        None | Some("forbidden" | "document_not_found" | "document_access_denied")
    )
}

pub(super) fn map_attachment_verification_incident(err: &SyncError) -> Option<SyncError> {
    match err {
        SyncError::Crypto(msg) => {
            let code = if msg.contains("signature") {
                KeyingVerificationCode::SignatureMismatch
            } else if msg.contains("hash") {
                KeyingVerificationCode::HashMismatch
            } else if msg.contains("unverified document manifest") || msg.contains("missing") {
                KeyingVerificationCode::MissingDependency
            } else {
                KeyingVerificationCode::InvalidShape
            };
            Some(SyncError::Keying(KeyingRefusal::verification(
                code,
                msg.clone(),
            )))
        }
        SyncError::Protocol(msg) => {
            let code = if msg.contains("duplicate slotId") {
                KeyingVerificationCode::DuplicateEntry
            } else {
                KeyingVerificationCode::InvalidShape
            };
            Some(SyncError::Keying(KeyingRefusal::verification(
                code,
                msg.clone(),
            )))
        }
        // Keying/FalseGroupPolicy are already recorded verbatim by the caller;
        // network, HTTP, and SQLite I/O errors are not keying incidents.
        _ => None,
    }
}

pub(super) fn projection_has_document_manifest(
    doc_projection: &Value,
    manifest_hash: &str,
) -> bool {
    if doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        == Some(manifest_hash)
    {
        return true;
    }
    list(doc_projection, "documentManifestHistory")
        .iter()
        .any(|entry| entry.get("manifestHash").and_then(Value::as_str) == Some(manifest_hash))
}

/// Verified target hashes and counts derived exclusively from the verified
/// document manifest, verified linked-container heads, and signed content-key
/// bundle targets, and cross-checked against served summary fields.
pub(super) struct VerifiedProjectionSummary {
    document_key_target_hash: String,
    document_kek_target_count: usize,
    linked_container_key_epoch_count: usize,
    linked_container_manifest_count: usize,
    link_set_manifest_hash: String,
    content_key_target_hash: String,
    content_key_target_count: usize,
}

fn hash_mismatch(message: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        message,
    ))
}

fn sorted_strings_from_field(rows: &[Value], field: &str) -> Result<Vec<String>, SyncError> {
    let mut values = Vec::with_capacity(rows.len());
    for row in rows {
        let s = row
            .get(field)
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::Protocol(format!("verified target missing {field}")))?;
        values.push(s.to_owned());
    }
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    Ok(values)
}

fn project_target_refs(value: &Value, label: &str) -> Result<Value, SyncError> {
    let arr = value
        .as_array()
        .ok_or_else(|| hash_mismatch(&format!("{label} must be an array")))?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            return Err(hash_mismatch(&format!("{label} entry must be an object")));
        };
        let get = |k: &str| obj.get(k).cloned().unwrap_or(Value::Null);
        out.push(crate::json_obj! {
            "containerId": get("containerId"),
            "containerManifestHash": get("containerManifestHash"),
            "containerKeyEpochId": get("containerKeyEpochId"),
            "containerKeyEpoch": get("containerKeyEpoch"),
        });
    }
    Ok(Value::Array(out))
}

fn sorted_served_strings(obj: &Value, field: &str) -> Result<Vec<String>, SyncError> {
    let arr = obj
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| hash_mismatch(&format!("documentKekTargets missing {field} array")))?;
    let mut values = Vec::with_capacity(arr.len());
    for entry in arr {
        let s = entry.as_str().ok_or_else(|| {
            hash_mismatch(&format!(
                "documentKekTargets.{field} entry must be a string"
            ))
        })?;
        values.push(s.to_owned());
    }
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    Ok(values)
}

fn verify_kek_targets(
    kek_targets: &Value,
    link_set_manifest_hash: &str,
    doc_targets: &[Value],
    document_key_target_hash: &str,
    expected_manifests: &[String],
    expected_epochs: &[String],
) -> Result<(), SyncError> {
    let check_str = |k: &str, want: &str| {
        if kek_targets.get(k).and_then(Value::as_str) == Some(want) {
            Ok(())
        } else {
            Err(hash_mismatch(&format!("documentKekTargets.{k} mismatch")))
        }
    };
    check_str("linkSetManifestHash", link_set_manifest_hash)?;
    check_str("documentKeyTargetHash", document_key_target_hash)?;
    let served = kek_targets
        .get("targets")
        .filter(|v| v.is_array())
        .ok_or_else(|| hash_mismatch("documentKekTargets missing targets"))?;
    let refs = project_target_refs(served, "documentKekTargets.targets")?;
    if served.as_array().map_or(0, Vec::len) != doc_targets.len()
        || compute_document_content_key_target_hash(&refs)? != document_key_target_hash
    {
        return Err(hash_mismatch("documentKekTargets.targets mismatch"));
    }
    if sorted_served_strings(kek_targets, "linkedContainerManifestHashes")? != expected_manifests {
        return Err(hash_mismatch("linkedContainerManifestHashes mismatch"));
    }
    if sorted_served_strings(kek_targets, "linkedContainerKeyEpochIds")? != expected_epochs {
        return Err(hash_mismatch("linkedContainerKeyEpochIds mismatch"));
    }
    Ok(())
}

/// Derives `documentKekTargets` and `contentKeyBundle` summary hashes and
/// counts from verified projection manifests and bundle targets, refusing any
/// forged server summary field with [`SyncError::Keying`].
pub(super) fn verify_projection_summary_fields(
    doc_projection: &Value,
) -> Result<VerifiedProjectionSummary, SyncError> {
    let link_set_manifest_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("verified documentManifest missing manifestHash"))?
        .to_owned();
    let doc_targets = verified_targets(doc_projection)?;
    let document_key_target_hash =
        compute_document_content_key_target_hash(&Value::Array(doc_targets.clone()))?;
    let expected_manifests = sorted_strings_from_field(&doc_targets, "containerManifestHash")?;
    let expected_epochs = sorted_strings_from_field(&doc_targets, "containerKeyEpochId")?;

    let kek_targets = doc_projection
        .get("documentKekTargets")
        .filter(|v| v.is_object())
        .ok_or_else(|| hash_mismatch("projection missing documentKekTargets"))?;
    verify_kek_targets(
        kek_targets,
        &link_set_manifest_hash,
        &doc_targets,
        &document_key_target_hash,
        &expected_manifests,
        &expected_epochs,
    )?;

    let content_key = doc_projection
        .get("contentKeyBundle")
        .filter(|v| v.is_object())
        .ok_or_else(|| hash_mismatch("projection missing contentKeyBundle"))?;
    let bundle_targets = content_key
        .get("targets")
        .filter(|v| v.is_array())
        .ok_or_else(|| hash_mismatch("contentKeyBundle missing targets"))?;
    let bundle_refs = project_target_refs(bundle_targets, "contentKeyBundle.targets")?;
    let content_key_target_hash = compute_document_content_key_target_hash(&bundle_refs)?;
    if content_key.get("targetHash").and_then(Value::as_str)
        != Some(content_key_target_hash.as_str())
    {
        return Err(hash_mismatch("contentKeyBundle.targetHash mismatch"));
    }

    Ok(VerifiedProjectionSummary {
        document_key_target_hash,
        document_kek_target_count: doc_targets.len(),
        linked_container_key_epoch_count: expected_epochs.len(),
        linked_container_manifest_count: expected_manifests.len(),
        link_set_manifest_hash,
        content_key_target_hash,
        content_key_target_count: bundle_targets.as_array().map_or(0, Vec::len),
    })
}

/// Projects the verified `doc_projection`, verified target summary, and
/// verified active `bindings` into the exact summary shape Document Get Info
/// displays.
pub(super) fn show_document_access(
    doc_projection: &Value,
    summary: &VerifiedProjectionSummary,
    bindings: &[BlobAttachmentSummaryWire],
) -> Value {
    let manifest_bundle = doc_projection
        .get("documentManifest")
        .unwrap_or(&Value::Null);
    let manifest = manifest_bundle.get("manifest").unwrap_or(&Value::Null);
    let state = manifest_bundle.get("state").unwrap_or(&Value::Null);
    let content_key = doc_projection
        .get("contentKeyBundle")
        .unwrap_or(&Value::Null);
    let opt = |obj: &Value, key: &str| obj.get(key).cloned().unwrap_or(Value::Null);

    let authorizing_paths: Vec<Value> = list(doc_projection, "authorizingContainerPaths")
        .iter()
        .map(|entry| {
            let path = list(entry, "path");
            let leaf_bundle = path.last().unwrap_or(&Value::Null);
            let leaf_state = leaf_bundle.get("state").unwrap_or(&Value::Null);
            let leaf_kek = list(entry, "containerKeks").last().unwrap_or(&Value::Null);
            let pick = |key: &str| {
                leaf_state
                    .get(key)
                    .or_else(|| entry.get(key))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            };
            crate::json_obj! {
                "containerId": pick("containerId"),
                "containerKeyEpoch": opt(leaf_kek, "containerKeyEpoch"),
                "containerKeyEpochId": opt(leaf_kek, "containerKeyEpochId"),
                "leafManifestHash": opt(leaf_bundle, "manifestHash"),
                "organizationId": pick("organizationId"),
                "pathLength": path.len(),
            }
        })
        .collect();

    let mut attachment_rows: Vec<Value> = bindings
        .iter()
        .map(|b| {
            crate::json_obj! {
                "bindingId": b.binding_id.as_str(),
                "blobId": b.blob_id.as_str(),
                "slotId": b.slot_id.as_str(),
            }
        })
        .collect();
    sort_stable_by(&mut attachment_rows, |left, right| {
        let [left_slot, right_slot] =
            [left, right].map(|v| v.get("slotId").and_then(Value::as_str).unwrap_or_default());
        compare_canonical_strings(left_slot, right_slot)
    });

    let manifest_epoch = state
        .get("epoch")
        .or_else(|| manifest.get("epoch"))
        .and_then(Value::as_i64);
    let previous_manifest_hash = state
        .get("previousManifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let referenced_principal_count = manifest
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
        .map(Vec::len);

    crate::json_obj! {
        "status": "read",
        "activeAttachmentBindings": attachment_rows,
        "authorizingContainerPaths": authorizing_paths,
        "contentKeyEpoch": opt(content_key, "contentKeyEpoch"),
        "contentKeyTargetCount": summary.content_key_target_count,
        "contentKeyTargetHash": summary.content_key_target_hash.as_str(),
        "currentManifestHash": summary.link_set_manifest_hash.as_str(),
        "documentContainerManifestHistoryCount": list(doc_projection, "documentContainerManifestHistory").len(),
        "documentKekTargetCount": summary.document_kek_target_count,
        "documentKeyTargetHash": summary.document_key_target_hash.as_str(),
        "documentManifestContainerPathCount": list(doc_projection, "documentManifestContainerPaths").len(),
        "documentManifestHistoryCount": list(doc_projection, "documentManifestHistory").len(),
        "linkedContainerKeyEpochCount": summary.linked_container_key_epoch_count,
        "linkedContainerManifestCount": summary.linked_container_manifest_count,
        "linkSetManifestHash": summary.link_set_manifest_hash.as_str(),
        "manifestEpoch": manifest_epoch,
        "previousManifestHash": previous_manifest_hash,
        "referencedPrincipalCount": referenced_principal_count,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tearleads_client::ports::PortError;
    use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

    use super::{
        map_attachment_verification_incident, projection_has_document_manifest,
        show_document_access, verify_projection_summary_fields,
    };
    use crate::sync::SyncError;
    use crate::sync::attachments::BlobAttachmentSummaryWire;
    use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;

    fn dummy_binding(slot_id: &str, binding_id: &str, blob_id: &str) -> BlobAttachmentSummaryWire {
        BlobAttachmentSummaryWire {
            binding_id: binding_id.to_owned(),
            blob_id: blob_id.to_owned(),
            slot_id: slot_id.to_owned(),
            previous_binding_id: None,
            document_manifest_hash: "m-2".to_owned(),
            binding_event: json!({}),
            write_header: json!({}),
            blob_kek_targets: json!({}),
            write_authorization: json!({}),
            content_key_bundle: json!({}),
            content_key_epoch: 1,
            bytes_missing: false,
        }
    }

    #[test]
    fn show_document_access_projects_verified_fields_and_sorts_bindings() {
        let leaf_hash = "c".repeat(64);
        let root_hash = "b".repeat(64);
        let target = json!({
            "containerId": "ctr-sub",
            "containerManifestHash": leaf_hash,
            "containerKeyEpochId": "k-sub",
            "containerKeyEpoch": 4,
        });
        let target_hash =
            compute_document_content_key_target_hash(&json!([target.clone()])).unwrap();
        let proj = json!({
            "documentManifest": {
                "manifestHash": "m-2",
                "manifest": { "epoch": 2, "referencedPrincipalHeads": [{ "principalId": "g-1" }] },
                "state": {
                    "epoch": 2,
                    "previousManifestHash": "m-1",
                    "linkedContainerIds": ["ctr-sub"],
                },
            },
            "documentManifestHistory": [{ "manifestHash": "m-1" }],
            "documentContainerManifestHistory": [{ "manifestHash": root_hash }, { "manifestHash": leaf_hash }],
            "documentManifestContainerPaths": [[{ "manifestHash": leaf_hash }]],
            "authorizingContainerPaths": [{
                "containerId": "ctr-sub",
                "organizationId": "org-1",
                "path": [
                    { "manifestHash": root_hash, "state": { "containerId": "ctr-root", "organizationId": "org-1", "containerKeyEpochId": "k-root", "containerKeyPublicKey": "AAAA" } },
                    { "manifestHash": leaf_hash, "state": { "containerId": "ctr-sub", "organizationId": "org-1", "containerKeyEpochId": "k-sub", "containerKeyPublicKey": "BBBB" } },
                ],
                "containerKeks": [
                    { "containerKeyEpoch": 1, "containerKeyEpochId": "k-root" },
                    { "containerKeyEpoch": 4, "containerKeyEpochId": "k-sub" },
                ],
            }],
            "contentKeyBundle": {
                "contentKeyEpoch": 3,
                "targetHash": target_hash,
                "targets": [target.clone()],
            },
            "documentKekTargets": {
                "documentKeyTargetHash": target_hash,
                "linkSetManifestHash": "m-2",
                "linkedContainerKeyEpochIds": ["k-sub"],
                "linkedContainerManifestHashes": [leaf_hash],
                "targets": [target],
            },
        });
        let summary = verify_projection_summary_fields(&proj).unwrap();
        let shown = show_document_access(
            &proj,
            &summary,
            &[
                dummy_binding("z-slot", "bind-z", "blob-z"),
                dummy_binding("a-slot", "bind-a", "blob-a"),
            ],
        );
        assert_eq!(shown["status"], "read");
        assert_eq!(shown["currentManifestHash"], "m-2");
        assert_eq!(shown["previousManifestHash"], "m-1");
        assert_eq!(shown["manifestEpoch"], 2);
        assert_eq!(shown["referencedPrincipalCount"], 1);
        assert_eq!(shown["contentKeyEpoch"], 3);
        assert_eq!(shown["contentKeyTargetCount"], 1);
        assert_eq!(shown["contentKeyTargetHash"], target_hash);
        assert_eq!(shown["documentKekTargetCount"], 1);
        assert_eq!(shown["documentKeyTargetHash"], target_hash);
        assert_eq!(
            shown["authorizingContainerPaths"],
            json!([{
                "containerId": "ctr-sub", "containerKeyEpoch": 4, "containerKeyEpochId": "k-sub",
                "leafManifestHash": leaf_hash, "organizationId": "org-1", "pathLength": 2,
            }])
        );
        assert_eq!(
            shown["activeAttachmentBindings"],
            json!([
                { "bindingId": "bind-a", "blobId": "blob-a", "slotId": "a-slot" },
                { "bindingId": "bind-z", "blobId": "blob-z", "slotId": "z-slot" },
            ])
        );
        assert!(projection_has_document_manifest(&proj, "m-2"));
        assert!(projection_has_document_manifest(&proj, "m-1"));
        assert!(!projection_has_document_manifest(&proj, "m-3"));
    }

    #[test]
    fn maps_crypto_and_protocol_attachment_errors_to_keying_incidents() {
        let expect_code = |err: SyncError, want: KeyingVerificationCode| {
            let mapped = map_attachment_verification_incident(&err);
            assert!(matches!(
                mapped,
                Some(SyncError::Keying(ref r)) if r.kind == KeyingRefusalKind::Verification(want)
            ));
        };
        expect_code(
            SyncError::crypto("adopted bindingEvent ML-DSA-87 signature invalid"),
            KeyingVerificationCode::SignatureMismatch,
        );
        expect_code(
            SyncError::crypto("attachment binding cites unverified document manifest m-9"),
            KeyingVerificationCode::MissingDependency,
        );
        expect_code(
            SyncError::protocol("duplicate slotId 'a' in document attachments response"),
            KeyingVerificationCode::DuplicateEntry,
        );
        assert!(
            map_attachment_verification_incident(&SyncError::Port(PortError::Network(
                "offline".into()
            )))
            .is_none()
        );
    }
}
