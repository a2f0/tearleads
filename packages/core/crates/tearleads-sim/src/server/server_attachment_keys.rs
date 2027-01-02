//! The keys of a document's files: which folders' keys they are sealed for now,
//! and the new envelopes that come with a link or an unlink.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::attachments::{
    BlobAccessManifestInput, BlobContentKeyTargetRef, compute_blob_access_manifest_hash,
    compute_blob_target_hash,
};
use tearleads_engine::sync::ids::{BlobId, OrganizationId};

use crate::server_http::json_response;
use crate::server_http_bindings::build_projection_targets;
use crate::server_types::{SimAttachmentBinding, SimServer};

fn text(value: &Value, name: &str) -> String {
    let found = value.get(name).and_then(Value::as_str);
    found.unwrap_or_default().to_owned()
}

fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    let found = value.get(name).and_then(Value::as_array);
    found.map_or(&[], Vec::as_slice)
}

/// The folder keys in `targets` as the ones that `binding`'s file is sealed for.
fn folder_keys(binding: &SimAttachmentBinding, targets: &[Value]) -> Vec<BlobContentKeyTargetRef> {
    let mut keys: Vec<_> = targets
        .iter()
        .map(|target| BlobContentKeyTargetRef {
            binding_id: binding.binding_id.clone(),
            document_id: binding.document_id.clone(),
            container_id: text(target, "containerId"),
            container_manifest_hash: text(target, "containerManifestHash"),
            container_key_epoch_id: text(target, "containerKeyEpochId"),
            container_key_epoch: target
                .get("containerKeyEpoch")
                .and_then(Value::as_u64)
                .and_then(|epoch| u32::try_from(epoch).ok())
                .unwrap_or(1),
        })
        .collect();
    keys.sort_by(|one, other| {
        let key = |target: &BlobContentKeyTargetRef| {
            let (folder, epoch) = (&target.container_id, &target.container_key_epoch_id);
            (folder.clone(), epoch.clone())
        };
        key(one).cmp(&key(other))
    });
    keys
}

/// Refuses a link or an unlink unless it brings new envelopes for exactly the
/// files that are attached, for the folders in `content_key_bundle`.
pub(crate) fn check_blob_rewraps(
    srv: &SimServer,
    doc_id: &str,
    body: &Value,
    content_key_bundle: &Value,
) -> Result<(), HttpResponse> {
    let attached: BTreeMap<&str, &SimAttachmentBinding> = srv
        .bindings_by_doc
        .get(doc_id)
        .into_iter()
        .flat_map(BTreeMap::values)
        .map(|binding| (binding.blob_id.as_str(), binding))
        .collect();
    let rewraps = list(body, "blobRewraps");
    let mut sent: Vec<String> = rewraps
        .iter()
        .map(|rewrap| text(rewrap, "blobId"))
        .collect();
    sent.sort();
    if !attached.keys().eq(sent.iter()) {
        return Err(json_response(
            409,
            &json!({
                "code": "document_link_attachments_changed",
                "error": "Document attachments changed; retry the link with current blob keys",
            }),
        ));
    }
    for rewrap in rewraps {
        let Some(binding) = attached.get(text(rewrap, "blobId").as_str()) else {
            continue;
        };
        let epoch = rewrap.get("contentKeyEpoch").and_then(Value::as_u64);
        if epoch != Some(u64::from(binding.content_key_epoch)) {
            let error = json!({ "error": "Blob content key epoch changed" });
            return Err(json_response(409, &error));
        }
        let wanted = folder_keys(binding, list(content_key_bundle, "targets"));
        let sent = list(rewrap, "targets");
        let about_this_file = sent.iter().all(|target| {
            text(target, "documentId") == doc_id && text(target, "bindingId") == binding.binding_id
        });
        if !about_this_file || folder_keys(binding, sent) != wanted {
            let error = json!({ "error": "Blob rewrap must cover the changed document" });
            return Err(json_response(409, &error));
        }
    }
    Ok(())
}

/// Stores the envelopes that [`check_blob_rewraps`] accepted.
pub(crate) fn apply_blob_rewraps(srv: &mut SimServer, doc_id: &str, body: &Value) {
    let Some(slots) = srv.bindings_by_doc.get_mut(doc_id) else {
        return;
    };
    for rewrap in list(body, "blobRewraps") {
        let blob_id = text(rewrap, "blobId");
        for binding in slots.values_mut().filter(|one| one.blob_id == blob_id) {
            let targets = list(rewrap, "targets");
            let hash = compute_blob_target_hash(&folder_keys(binding, targets));
            if let (Ok(hash), Some(bundle)) = (hash, binding.content_key_bundle.as_object_mut()) {
                bundle.insert("targets".to_owned(), json!(targets));
                bundle.insert("targetHash".to_owned(), json!(hash));
            }
        }
    }
}

/// One file as `GET /documents/:id/attachments` lists it. Its folders and their
/// keys are those of today, and `writeAuthorization` names those of the upload if
/// they were others.
pub(crate) fn attachment_json(srv: &SimServer, binding: &SimAttachmentBinding) -> Value {
    let uploaded = &binding.blob_kek_targets;
    let current = match current_targets(srv, binding) {
        Some(Ok(current)) => current,
        _ => uploaded.clone(),
    };
    let unchanged = current.get("blobKeyTargetHash") == uploaded.get("blobKeyTargetHash");
    json!({
        "bindingId": binding.binding_id,
        "blobId": binding.blob_id,
        "slotId": binding.slot_id,
        "previousBindingId": binding.previous_binding_id,
        "documentManifestHash": binding.document_manifest_hash,
        "bindingEvent": binding.binding_event,
        "writeHeader": binding.write_header,
        "blobKekTargets": current,
        "writeAuthorization": if unchanged { &binding.write_authorization } else { uploaded },
        "contentKeyBundle": binding.content_key_bundle,
    })
}

/// `None` for a document that the world was seeded with without a projection.
fn current_targets(
    srv: &SimServer,
    binding: &SimAttachmentBinding,
) -> Option<Result<Value, SyncError>> {
    let document = srv.documents.get(&binding.document_id)?;
    let signed = srv.projections.documents.get(&binding.document_id)?;
    let folders = list(signed.projection.get("documentKekTargets")?, "targets");
    if folders.is_empty() {
        return None;
    }
    let targets = folder_keys(binding, folders);
    Some(targets_json(
        binding,
        &document.organization_id,
        &document.manifest_hash,
        &targets,
    ))
}

fn targets_json(
    binding: &SimAttachmentBinding,
    organization_id: &str,
    manifest_hash: &str,
    targets: &[BlobContentKeyTargetRef],
) -> Result<Value, SyncError> {
    let target_hash = compute_blob_target_hash(targets)?;
    let targets: Vec<Value> = targets
        .iter()
        .map(BlobContentKeyTargetRef::to_json)
        .collect();
    let access_hash = compute_blob_access_manifest_hash(&BlobAccessManifestInput {
        blob_id: BlobId::new(&binding.blob_id),
        organization_id: OrganizationId::new(organization_id),
        active_binding_ids: std::slice::from_ref(&binding.binding_id),
        document_manifest_hashes: &[manifest_hash.to_owned()],
        linked_container_manifest_hashes: &sorted_texts(&targets, "containerManifestHash"),
        linked_container_key_epoch_ids: &sorted_texts(&targets, "containerKeyEpochId"),
        blob_key_target_hash: &target_hash,
    })?;
    let (current, _) = build_projection_targets(
        &binding.blob_id,
        organization_id,
        &binding.binding_id,
        manifest_hash,
        &access_hash,
        &target_hash,
        &targets,
    );
    Ok(current)
}

/// The different values of `field` in `targets`, sorted.
pub(crate) fn sorted_texts(targets: &[Value], field: &str) -> Vec<String> {
    let mut values: Vec<String> = targets.iter().map(|target| text(target, field)).collect();
    values.sort();
    values.dedup();
    values
}
