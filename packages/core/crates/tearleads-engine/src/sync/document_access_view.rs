//! Summary projection and attachment verification incident mapping for
//! [`super::ReadDocumentAccessStepMachine`].

use serde_json::Value;
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::super::SyncError;
use super::super::super::attachments::BlobAttachmentSummaryWire;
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

/// Projects the verified `doc_projection` and verified active `bindings` into
/// the exact summary shape Document Get Info displays.
pub(super) fn show_document_access(
    doc_projection: &Value,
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
    let kek_targets = doc_projection
        .get("documentKekTargets")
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
                entry
                    .get(key)
                    .or_else(|| leaf_state.get(key))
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

    let manifest_epoch = manifest
        .get("epoch")
        .or_else(|| state.get("epoch"))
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
        "contentKeyTargetCount": list(content_key, "targets").len(),
        "contentKeyTargetHash": opt(content_key, "targetHash"),
        "currentManifestHash": opt(manifest_bundle, "manifestHash"),
        "documentContainerManifestHistoryCount": list(doc_projection, "documentContainerManifestHistory").len(),
        "documentKekTargetCount": list(kek_targets, "targets").len(),
        "documentKeyTargetHash": opt(kek_targets, "documentKeyTargetHash"),
        "documentManifestContainerPathCount": list(doc_projection, "documentManifestContainerPaths").len(),
        "documentManifestHistoryCount": list(doc_projection, "documentManifestHistory").len(),
        "linkedContainerKeyEpochCount": list(kek_targets, "linkedContainerKeyEpochIds").len(),
        "linkedContainerManifestCount": list(kek_targets, "linkedContainerManifestHashes").len(),
        "linkSetManifestHash": opt(kek_targets, "linkSetManifestHash"),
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
        show_document_access,
    };
    use crate::sync::SyncError;
    use crate::sync::attachments::BlobAttachmentSummaryWire;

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
        let proj = json!({
            "documentManifest": {
                "manifestHash": "m-2",
                "manifest": { "epoch": 2, "referencedPrincipalHeads": [{ "principalId": "g-1" }] },
                "state": { "epoch": 2, "previousManifestHash": "m-1" },
            },
            "documentManifestHistory": [{ "manifestHash": "m-1" }],
            "documentContainerManifestHistory": [{ "manifestHash": "c-0" }, { "manifestHash": "c-1" }],
            "documentManifestContainerPaths": [[{ "manifestHash": "c-1" }]],
            "authorizingContainerPaths": [{
                "containerId": "ctr-sub",
                "organizationId": "org-1",
                "path": [
                    { "manifestHash": "c-root", "state": { "containerId": "ctr-root", "organizationId": "org-1" } },
                    { "manifestHash": "c-sub", "state": { "containerId": "ctr-sub", "organizationId": "org-1" } },
                ],
                "containerKeks": [
                    { "containerKeyEpoch": 1, "containerKeyEpochId": "k-root" },
                    { "containerKeyEpoch": 4, "containerKeyEpochId": "k-sub" },
                ],
            }],
            "contentKeyBundle": { "contentKeyEpoch": 3, "targetHash": "ck-hash", "targets": [1, 2] },
            "documentKekTargets": {
                "documentKeyTargetHash": "dk-hash",
                "linkSetManifestHash": "m-2",
                "linkedContainerKeyEpochIds": ["k-sub"],
                "linkedContainerManifestHashes": ["c-sub"],
                "targets": [1, 2, 3],
            },
        });
        let shown = show_document_access(
            &proj,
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
        assert_eq!(shown["contentKeyTargetCount"], 2);
        assert_eq!(shown["documentKekTargetCount"], 3);
        assert_eq!(
            shown["authorizingContainerPaths"],
            json!([{
                "containerId": "ctr-sub", "containerKeyEpoch": 4, "containerKeyEpochId": "k-sub",
                "leafManifestHash": "c-sub", "organizationId": "org-1", "pathLength": 2,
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
        let sig = map_attachment_verification_incident(&SyncError::crypto(
            "adopted bindingEvent ML-DSA-87 signature invalid",
        ));
        assert!(matches!(
            sig,
            Some(SyncError::Keying(ref r))
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
        ));
        let dep = map_attachment_verification_incident(&SyncError::crypto(
            "attachment binding cites unverified document manifest m-9",
        ));
        assert!(matches!(
            dep,
            Some(SyncError::Keying(ref r))
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
        ));
        let dup = map_attachment_verification_incident(&SyncError::protocol(
            "duplicate slotId 'a' in document attachments response",
        ));
        assert!(matches!(
            dup,
            Some(SyncError::Keying(ref r))
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::DuplicateEntry)
        ));
        assert!(
            map_attachment_verification_incident(&SyncError::Port(PortError::Network(
                "offline".into()
            )))
            .is_none()
        );
    }
}
