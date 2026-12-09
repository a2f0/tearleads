//! Document-manifest and container-path anchoring checks for attachment blob
//! `WriteHeader` verification (`blobWriteAuthorizationAnchor.ts` parity).

use std::collections::BTreeSet;

use serde_json::Value;

use super::super::SyncError;
use super::keys::BlobContentKeyTargetRef;
use super::verify::VerifiedBlobKekProjection;

pub(super) fn assert_write_targets_anchored_to_document(
    doc_auth_json: &Value,
    write_header: &Value,
    write_targets: &VerifiedBlobKekProjection,
    document_id: &str,
    document_manifest_hash: &str,
) -> Result<(), SyncError> {
    let anchored_doc_hash = doc_auth_json
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str);
    let anchored_containers: BTreeSet<&str> = doc_auth_json
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let has_anchored_manifest = anchored_doc_hash == Some(document_manifest_hash)
        && anchored_doc_hash.is_some_and(|h| {
            write_targets
                .document_manifest_hashes
                .iter()
                .any(|dh| dh == h)
        });
    let doc_targets: Vec<&BlobContentKeyTargetRef> = write_targets
        .targets
        .iter()
        .filter(|t| t.document_id == document_id)
        .collect();
    let all_doc_targets_anchored = !doc_targets.is_empty()
        && doc_targets
            .iter()
            .all(|t| anchored_containers.contains(t.container_id.as_str()));
    if !has_anchored_manifest || !all_doc_targets_anchored {
        return Err(SyncError::Crypto(
            "attachment blob writeAuthorization is not anchored to a verified document manifest and linked container"
                .to_owned(),
        ));
    }
    assert_write_header_deps_anchored(doc_auth_json, write_header, &doc_targets)
}

fn assert_write_header_deps_anchored(
    doc_auth_json: &Value,
    write_header: &Value,
    anchored_targets: &[&BlobContentKeyTargetRef],
) -> Result<(), SyncError> {
    let anchored_leaf_hashes: BTreeSet<&str> = anchored_targets
        .iter()
        .map(|t| t.container_manifest_hash.as_str())
        .collect();
    let mut allowed_hashes = anchored_leaf_hashes.clone();
    let containers = doc_auth_json
        .get("containers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if let Some(chains) = doc_auth_json.get("chains").and_then(Value::as_array) {
        for chain in chains {
            let idxs: Vec<usize> = chain
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_u64().and_then(|n| usize::try_from(n).ok()))
                .collect();
            let leaf_hash = idxs
                .last()
                .and_then(|&i| containers.get(i))
                .and_then(|c| c.get("manifestHash"))
                .and_then(Value::as_str);
            if leaf_hash.is_some_and(|h| anchored_leaf_hashes.contains(h)) {
                for &idx in &idxs {
                    if let Some(h) = containers
                        .get(idx)
                        .and_then(|c| c.get("manifestHash"))
                        .and_then(Value::as_str)
                    {
                        allowed_hashes.insert(h);
                    }
                }
            }
        }
    }
    let deps = write_header
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if deps.is_empty()
        || !deps
            .iter()
            .all(|d| d.as_str().is_some_and(|h| allowed_hashes.contains(h)))
    {
        return Err(SyncError::Crypto(
            "attachment blob writeHeader cites an unanchored container manifest".to_owned(),
        ));
    }
    Ok(())
}
