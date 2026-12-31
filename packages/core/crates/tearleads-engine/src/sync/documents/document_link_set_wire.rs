//! Explicit JSON wire assembly for primed document writer projections after a
//! verified `POST /documents/{id}/link` or `/unlink` mutation.

use serde_json::Value;

use crate::sync::documents::document_link_set::DocumentLinkSetOp;
use crate::sync::documents::document_link_set::submit::UpdatedDocProjectionInput;
use crate::sync::documents::document_link_set_parse::wrap_target_ref_json;
use crate::sync::documents::document_stale_heal_parse::VerifiedDocWrapTarget;
use crate::sync::steps::policy::step_projection_checkpoints::linked_folder_leaf_id;

fn merge_updated_content_key_bundle(
    document_id: &str,
    prev_doc_proj: &Value,
    request_bundle: &Value,
) -> Value {
    let mut ckb = request_bundle.clone();
    if let Some(obj) = ckb.as_object_mut() {
        obj.insert(
            "documentId".to_owned(),
            Value::String(document_id.to_owned()),
        );
        if let Some(prev_ckb) = prev_doc_proj
            .get("contentKeyBundle")
            .and_then(Value::as_object)
        {
            for carry_field in ["sealedKeyring", "predecessorBridge", "signedBundle"] {
                if !obj.contains_key(carry_field)
                    && let Some(val) = prev_ckb.get(carry_field)
                {
                    obj.insert(carry_field.to_owned(), val.clone());
                }
            }
        }
    }
    ckb
}

fn build_updated_kek_targets(
    document_id: &str,
    next_manifest_hash: &str,
    next_targets: &[VerifiedDocWrapTarget],
    request_bundle: &Value,
) -> Value {
    let target_hash = request_bundle
        .get("targetHash")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let linked_ke_ids: Vec<&str> = next_targets
        .iter()
        .map(|t| t.key_epoch_id.as_str())
        .collect();
    let linked_mhs: Vec<&str> = next_targets
        .iter()
        .map(|t| t.manifest_hash.as_str())
        .collect();
    let targets_json: Vec<Value> = next_targets.iter().map(wrap_target_ref_json).collect();
    crate::json_obj! {
        "documentId": document_id,
        "documentKeyTargetHash": target_hash,
        "linkSetManifestHash": next_manifest_hash,
        "linkedContainerKeyEpochIds": linked_ke_ids,
        "linkedContainerManifestHashes": linked_mhs,
        "targets": targets_json,
    }
}

pub(in crate::sync) fn build_updated_doc_projection_raw(
    spec: &UpdatedDocProjectionInput<'_>,
    prev_doc_proj: &Value,
    target_proj: &Value,
    next_manifest_bundle: &Value,
    request_bundle: &Value,
) -> Value {
    let document_id = spec.document_id.as_str();
    let target_container_id = spec.target_container_id.as_str();
    let mut history: Vec<Value> = prev_doc_proj
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(prev_manifest) = prev_doc_proj.get("documentManifest") {
        history.push(prev_manifest.clone());
    }
    let folders = |list| {
        let folders = prev_doc_proj.get(list).and_then(Value::as_array);
        folders.cloned().unwrap_or_default()
    };
    let is_target = |folder: &Value| {
        linked_folder_leaf_id(folder).or_else(|| folder.get("containerId").and_then(Value::as_str))
            == Some(target_container_id)
    };
    let mut auth_paths: Vec<Value> = folders("authorizingContainerPaths");
    // The target may be among these if this user could not open it before.
    let mut public_paths: Vec<Value> = folders("linkedContainerPublicPaths");
    public_paths.retain(|folder| !is_target(folder));
    match spec.op {
        DocumentLinkSetOp::Link => {
            if !auth_paths.iter().any(is_target) {
                auth_paths.push(target_proj.clone());
            }
        }
        DocumentLinkSetOp::Unlink => {
            auth_paths.retain(|folder| !is_target(folder));
        }
    }
    let mut manifest_paths: Vec<Value> = prev_doc_proj
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(tp) = target_proj.get("path") {
        manifest_paths.push(tp.clone());
    }
    let ckb = merge_updated_content_key_bundle(document_id, prev_doc_proj, request_bundle);
    let kek_targets = build_updated_kek_targets(
        document_id,
        spec.next_manifest_hash.as_str(),
        spec.next_targets,
        request_bundle,
    );
    let mut updated = prev_doc_proj.clone();
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("documentManifest".to_owned(), next_manifest_bundle.clone());
        obj.insert("documentManifestHistory".to_owned(), Value::Array(history));
        obj.insert(
            "authorizingContainerPaths".to_owned(),
            Value::Array(auth_paths),
        );
        obj.insert(
            "linkedContainerPublicPaths".to_owned(),
            Value::Array(public_paths),
        );
        obj.insert(
            "documentManifestContainerPaths".to_owned(),
            Value::Array(manifest_paths),
        );
        obj.insert("contentKeyBundle".to_owned(), ckb);
        obj.insert("documentKekTargets".to_owned(), kek_targets);
    }
    updated
}
