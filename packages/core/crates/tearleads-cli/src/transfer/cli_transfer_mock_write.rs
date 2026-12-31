use serde_json::{Value, json};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::mutations::{
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
};
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use tearleads_engine::sync::{artifact_from_json, hex_lower};

use crate::cli_transfer_mock_state::{StoredContainer, StoredDoc};
use crate::error::CliError;
use crate::online_sync_mock_crypto::NOW;

pub(crate) fn apply_link_document_req(doc: &mut StoredDoc, req: &Value) -> Result<Value, CliError> {
    let target_cid = req
        .pointer("/body/containerId")
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::Runtime("link request missing body.containerId".to_owned()))?
        .to_owned();
    let prev_epoch = doc
        .bundle
        .pointer("/state/epoch")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let mut linked: Vec<String> = doc
        .bundle
        .pointer("/state/linkedContainerIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    if !linked.contains(&target_cid) {
        linked.push(target_cid);
    }
    linked.sort_by(|a, b| compare_canonical_strings(a, b));
    let event = req.get("event").cloned().unwrap_or(Value::Null);
    let body = req.get("body").cloned().unwrap_or(Value::Null);
    let event_hash = compute_event_hash(&event)?;
    let next_state = json!({
        "version": 1,
        "documentId": doc.id,
        "organizationId": doc.org_id,
        "epoch": prev_epoch + 1,
        "previousManifestHash": doc.manifest_hash,
        "eventHash": event_hash,
        "linkedContainerIds": linked,
    });
    let derived = derive_document_link_set_manifest_from_state(&next_state)?;
    doc.history.push(doc.bundle.clone());
    doc.manifest_hash.clone_from(&derived.manifest_hash);
    doc.bundle = json!({
        "event": { "body": body, "event": event, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    if let Some(ckb) = req.get("contentKeyBundle") {
        let target_hash = ckb
            .get("targetHash")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let targets = ckb
            .get("targets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        doc.kek_targets = json!({
            "documentId": doc.id,
            "linkSetManifestHash": derived.manifest_hash,
            "documentKeyTargetHash": target_hash,
            "targets": targets,
        });
        let mut next_ckb = ckb.clone();
        if let Some(obj) = next_ckb.as_object_mut() {
            let _ = obj.insert("documentId".to_owned(), Value::String(doc.id.clone()));
            if let Some(prev) = doc.content_key_bundle.as_object() {
                for carry in ["sealedKeyring", "predecessorBridge", "signedBundle"] {
                    if !obj.contains_key(carry)
                        && let Some(val) = prev.get(carry)
                    {
                        let _ = obj.insert(carry.to_owned(), val.clone());
                    }
                }
            }
        }
        doc.content_key_bundle = next_ckb;
    }
    Ok(json!({ "manifestHash": doc.manifest_hash }))
}

fn compute_event_hash(event: &Value) -> Result<String, CliError> {
    let art = artifact_from_json(event)?;
    let hash = read_artifact(Some(&art), "event", |v| {
        let ev = AccessEvent::normalize(v)?;
        access_event_hash(&ev)
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    Ok(hex_lower(&hash))
}

pub(crate) fn compute_sorted_wrap_targets(wraps: &[Value]) -> Vec<Value> {
    let mut rows: Vec<((String, String, String), Value)> = wraps
        .iter()
        .map(|w| {
            let k = w.get("recipientKind").and_then(Value::as_str).unwrap_or("");
            let r = w.get("recipientId").and_then(Value::as_str).unwrap_or("");
            let e = w
                .get("recipientKeyEpochId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let f = w
                .get("recipientKeyFingerprint")
                .and_then(Value::as_str)
                .unwrap_or("");
            (
                (k.to_owned(), r.to_owned(), e.to_owned()),
                json!({
                    "recipientKind": k,
                    "recipientId": r,
                    "recipientKeyEpochId": e,
                    "recipientKeyFingerprint": f,
                }),
            )
        })
        .collect();
    rows.sort_by(|(a, _), (b, _)| {
        compare_canonical_strings(&a.0, &b.0)
            .then_with(|| compare_canonical_strings(&a.1, &b.1))
            .then_with(|| compare_canonical_strings(&a.2, &b.2))
    });
    rows.into_iter().map(|(_, v)| v).collect()
}

pub(crate) fn build_stored_container_from_req(
    req: &Value,
) -> Result<(StoredContainer, Value), CliError> {
    let body = req.get("body").cloned().unwrap_or(Value::Null);
    let event = req.get("event").cloned().unwrap_or(Value::Null);
    let cid = event
        .get("objectId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let org_id = event
        .get("organizationId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let parent_id = body
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let meta_doc_id = body
        .get("metadataDocumentId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let event_hash = compute_event_hash(&event)?;
    let state = json!({
        "version": 1,
        "containerId": cid,
        "organizationId": org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "metadataDocumentId": meta_doc_id,
        "parentContainerId": parent_id,
        "parentManifestHash": body.get("parentManifestHash").cloned().unwrap_or(Value::Null),
        "systemSlot": body.get("systemSlot").cloned().unwrap_or(Value::Null),
        "directGrants": body.get("directGrants").cloned().unwrap_or_else(|| json!([])),
        "referencedPrincipalHeads": body.get("referencedPrincipalHeads").cloned().unwrap_or_else(|| json!([])),
        "referencedUserDeviceHeads": body.get("referencedUserDeviceHeads").cloned().unwrap_or_else(|| json!([])),
        "containerKeyEpochId": body.get("containerKeyEpochId").cloned().unwrap_or(Value::Null),
        "containerKeyPublicKey": body.get("containerKeyPublicKey").cloned().unwrap_or(Value::Null),
    });
    let derived = derive_container_manifest_from_state(&state)?;
    let bundle = json!({
        "event": { "event": event, "body": body, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let bundle_digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&bundle)?)?;
    let (kek_level, kek_ack) = build_container_kek_from_req(req, &cid, &derived.manifest_hash)?;
    let ack = json!({
        "bundleDigest": bundle_digest,
        "containerId": cid,
        "organizationId": org_id,
        "parentId": parent_id,
        "systemSlot": body.get("systemSlot").cloned().unwrap_or(Value::Null),
        "manifestHead": { "epoch": 1, "manifestHash": derived.manifest_hash },
        "eventHash": event_hash,
        "createdAt": NOW,
        "updatedAt": NOW,
        "containerKek": kek_ack,
    });
    Ok((
        StoredContainer {
            id: cid,
            org_id,
            parent_id,
            system_slot: body
                .get("systemSlot")
                .and_then(Value::as_str)
                .map(str::to_owned),
            meta_doc_id,
            manifest_hash: derived.manifest_hash,
            bundle,
            kek_level,
        },
        ack,
    ))
}

fn build_container_kek_from_req(
    req: &Value,
    cid: &str,
    manifest_hash: &str,
) -> Result<(Value, Value), CliError> {
    let key_epoch = req.get("keyEpoch").cloned().unwrap_or(Value::Null);
    let wraps = req
        .get("wraps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let targets = compute_sorted_wrap_targets(&wraps);
    let ep_id = key_epoch
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let parent_ep_id = key_epoch
        .get("parentContainerKeyEpochId")
        .cloned()
        .unwrap_or(Value::Null);
    let key_epoch_hash = compute_container_key_epoch_hash(&key_epoch)?;
    let key_target_hash =
        compute_container_kek_recipient_target_hash(&Value::Array(targets.clone()))?;
    let kek_level = json!({
        "accessManifestHash": manifest_hash,
        "containerId": cid,
        "containerKeyEpoch": 1,
        "containerKeyEpochId": ep_id,
        "containerManifestHistory": [],
        "keyEpoch": key_epoch,
        "keyEpochHash": key_epoch_hash,
        "keyring": Value::Null,
        "keyTargetHash": key_target_hash,
        "parentContainerKeyEpochId": parent_ep_id,
        "recipientTargets": targets,
        "wraps": wraps,
    });
    let kek_ack = json!({
        "containerKeyEpoch": 1,
        "containerKeyEpochId": ep_id,
        "keyEpochHash": key_epoch_hash,
        "keyringHash": Value::Null,
        "keyTargetHash": key_target_hash,
        "parentContainerKeyEpochId": parent_ep_id,
    });
    Ok((kek_level, kek_ack))
}

pub(crate) fn build_stored_doc_from_req(req: &Value) -> Result<(StoredDoc, Value), CliError> {
    let body = req.get("body").cloned().unwrap_or(Value::Null);
    let event = req.get("event").cloned().unwrap_or(Value::Null);
    let doc_id = event
        .get("objectId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let org_id = event
        .get("organizationId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let container_id = body
        .get("containerId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let event_hash = compute_event_hash(&event)?;
    let state = json!({
        "version": 1,
        "documentId": doc_id,
        "organizationId": org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "linkedContainerIds": [container_id],
    });
    let derived = derive_document_link_set_manifest_from_state(&state)?;
    let bundle = json!({
        "event": { "event": event, "body": body, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let bundle_digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&bundle)?)?;
    let ckb = req.get("contentKeyBundle").cloned().unwrap_or(Value::Null);
    let target_hash = ckb
        .get("targetHash")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let targets = ckb
        .get("targets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let kek_targets = json!({
        "documentId": doc_id,
        "linkSetManifestHash": derived.manifest_hash,
        "documentKeyTargetHash": target_hash,
        "targets": targets,
    });
    let stored_ckb = json!({
        "documentId": doc_id,
        "contentKeyEpoch": 1,
        "contentKeyCommitment": ckb.get("contentKeyCommitment").cloned().unwrap_or(Value::Null),
        "linkSetManifestHash": derived.manifest_hash,
        "targetHash": target_hash,
        "signedBundle": ckb.get("signedBundle").cloned().unwrap_or(Value::Null),
        "targets": targets,
    });

    let (updates, initial_sync_ack) = extract_initial_sync(req, &doc_id, stored_ckb.get("targets"));
    let mut ack = json!({
        "id": doc_id,
        "bundleDigest": bundle_digest,
        "contentKeyEpoch": 1,
        "eventHash": event_hash,
        "manifestHash": derived.manifest_hash,
        "targetHash": target_hash,
        "createdAt": NOW,
    });
    if let (Some(is_ack), Some(obj)) = (initial_sync_ack, ack.as_object_mut()) {
        let _ = obj.insert("initialSync".to_owned(), is_ack);
    }

    Ok((
        StoredDoc {
            id: doc_id,
            org_id,
            container_id,
            manifest_hash: derived.manifest_hash,
            bundle,
            history: Vec::new(),
            kek_targets,
            content_key_bundle: stored_ckb,
            updates,
        },
        ack,
    ))
}

fn extract_initial_sync(
    req: &Value,
    doc_id: &str,
    auth_targets: Option<&Value>,
) -> (Vec<Value>, Option<Value>) {
    let mut updates = Vec::new();
    let Some(out_arr) = req
        .get("initialSync")
        .and_then(|init| init.get("outgoingUpdates"))
        .and_then(Value::as_array)
    else {
        return (updates, None);
    };
    let mut accepted_ids = Vec::new();
    for upd in out_arr {
        if let Some(id) = upd.get("id").and_then(Value::as_str) {
            accepted_ids.push(Value::String(id.to_owned()));
            updates.push(normalize_stored_update(doc_id, upd, auth_targets));
        }
    }
    (
        updates,
        Some(json!({
            "acceptedOutgoingUpdateIds": accepted_ids,
            "commitLsn": "0/20",
        })),
    )
}

pub(crate) fn normalize_stored_update(
    doc_id: &str,
    upd: &Value,
    auth_targets: Option<&Value>,
) -> Value {
    let author_fp = upd
        .pointer("/writeHeader/writerKeyFingerprint")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut out = json!({
        "id": upd.get("id").cloned().unwrap_or(Value::Null),
        "documentId": doc_id,
        "accessEpoch": 1,
        "authorFingerprint": author_fp,
        "createdAt": NOW,
        "dependencyVersionVector": upd.get("dependencyVersionVector").cloned().unwrap_or(Value::Null),
        "partialStartVersionVector": upd.get("partialStartVersionVector").cloned().unwrap_or(Value::Null),
        "partialEndVersionVector": upd.get("partialEndVersionVector").cloned().unwrap_or(Value::Null),
        "plaintextHash": upd.get("plaintextHash").cloned().unwrap_or(Value::Null),
        "encryptedData": upd.get("encryptedData").cloned().unwrap_or(Value::Null),
        "writeHeader": upd.get("writeHeader").cloned().unwrap_or(Value::Null),
    });
    if let (Some(targets), Some(obj)) = (auth_targets, out.as_object_mut()) {
        let _ = obj.insert("authorizationTargets".to_owned(), targets.clone());
    }
    out
}
