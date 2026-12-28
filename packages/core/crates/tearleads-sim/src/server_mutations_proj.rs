//! Container KEK/manifest projection builders and dependent-projection rebasing
//! shared across verified container and document mutation routes.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_engine::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash,
};
use tearleads_engine::sync::mutations::derive_container_manifest_from_state;
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};

use crate::server_http::json_response;
use crate::server_mutations_doc_create::document_kek_targets_json;
use crate::server_projections::SimSignedProjection;
use crate::server_types::SimServer;

/// Canonical sorted recipient target entries matching `ack_verify::expected_targets_json`.
pub(crate) fn canonical_wrap_targets(wraps: &[Value]) -> Result<Vec<Value>, HttpResponse> {
    let bad = |msg: &str| json_response(400, &json!({ "code": "invalid_request", "error": msg }));
    let mut rows: Vec<((String, String, String), Value)> = Vec::with_capacity(wraps.len());
    let mut seen = BTreeSet::new();
    for w in wraps {
        let req = |k| {
            w.get(k)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| bad("wrap missing required target field"))
        };
        let (kind, rid, ep_id, fp) = (
            req("recipientKind")?,
            req("recipientId")?,
            req("recipientKeyEpochId")?,
            req("recipientKeyFingerprint")?,
        );
        if !seen.insert(format!("{kind}\0{rid}\0{ep_id}")) {
            return Err(bad("duplicate wrap target"));
        }
        rows.push((
            (kind.to_owned(), rid.to_owned(), ep_id.to_owned()),
            Value::Object(serde_json::Map::from_iter([
                ("recipientId".to_owned(), Value::String(rid.to_owned())),
                (
                    "recipientKeyEpochId".to_owned(),
                    Value::String(ep_id.to_owned()),
                ),
                (
                    "recipientKeyFingerprint".to_owned(),
                    Value::String(fp.to_owned()),
                ),
                ("recipientKind".to_owned(), Value::String(kind.to_owned())),
            ])),
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut rows, |lhs, rhs| {
        compare_canonical_strings(&lhs.0.0, &rhs.0.0)
            .then_with(|| compare_canonical_strings(&lhs.0.1, &rhs.0.1))
            .then_with(|| compare_canonical_strings(&lhs.0.2, &rhs.0.2))
    });
    Ok(rows.into_iter().map(|entry| entry.1).collect())
}

/// Builds a container KEK projection level and the matching `ContainerMutationResponse` ack.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_kek_and_mutation_ack(
    container_id: &str,
    org_id: &str,
    full_bundle: &Value,
    key_epoch: &Value,
    keyring: Option<&Value>,
    wraps: &[Value],
    manifest_history: &[Value],
    created_at: &str,
    updated_at: &str,
) -> Result<(Value, Value, Value), HttpResponse> {
    let err400 = |e: String| json_response(400, &json!({ "code": "invalid_request", "error": e }));
    let served =
        to_served_access_manifest_bundle(full_bundle).map_err(|e| err400(e.to_string()))?;
    let bundle_digest =
        compute_access_manifest_bundle_digest(&served).map_err(|e| err400(e.to_string()))?;
    let targets = Value::Array(canonical_wrap_targets(wraps)?);
    let key_epoch_hash =
        compute_container_key_epoch_hash(key_epoch).map_err(|e| err400(e.to_string()))?;
    let key_target_hash =
        compute_container_kek_recipient_target_hash(&targets).map_err(|e| err400(e.to_string()))?;
    let keyring_hash = match keyring.filter(|v| !v.is_null()) {
        Some(kr) => {
            Some(compute_container_kek_keyring_hash(kr).map_err(|e| err400(e.to_string()))?)
        }
        None => None,
    };
    let ep_num = key_epoch
        .get("keyEpoch")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let ep_id = key_epoch
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let parent_ep_id = key_epoch
        .get("parentContainerKeyEpochId")
        .cloned()
        .unwrap_or(Value::Null);
    let manifest_hash = full_bundle
        .get("manifestHash")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let state = full_bundle.get("state").unwrap_or(&Value::Null);
    let kek_level = Value::Object(serde_json::Map::from_iter([
        ("accessManifestHash".to_owned(), json!(manifest_hash)),
        ("containerId".to_owned(), json!(container_id)),
        ("containerKeyEpoch".to_owned(), json!(ep_num)),
        ("containerKeyEpochId".to_owned(), json!(ep_id)),
        (
            "containerManifestHistory".to_owned(),
            json!(manifest_history),
        ),
        ("keyEpoch".to_owned(), key_epoch.clone()),
        ("keyEpochHash".to_owned(), json!(key_epoch_hash)),
        ("keyTargetHash".to_owned(), json!(key_target_hash)),
        (
            "keyring".to_owned(),
            keyring.cloned().unwrap_or(Value::Null),
        ),
        ("parentContainerKeyEpochId".to_owned(), parent_ep_id.clone()),
        ("recipientTargets".to_owned(), targets),
        ("wraps".to_owned(), json!(wraps)),
    ]));
    let ack = json!({
        "bundleDigest": bundle_digest,
        "containerId": container_id,
        "organizationId": org_id,
        "parentId": state.get("parentContainerId").unwrap_or(&Value::Null),
        "systemSlot": state.get("systemSlot").unwrap_or(&Value::Null),
        "manifestHead": {
            "epoch": state.get("epoch").unwrap_or(&Value::Null),
            "manifestHash": manifest_hash,
        },
        "eventHash": full_bundle.pointer("/event/eventHash").unwrap_or(&Value::Null),
        "createdAt": created_at,
        "updatedAt": updated_at,
        "containerKek": {
            "containerKeyEpoch": ep_num,
            "containerKeyEpochId": ep_id,
            "keyEpochHash": key_epoch_hash,
            "keyringHash": keyring_hash,
            "keyTargetHash": key_target_hash,
            "parentContainerKeyEpochId": parent_ep_id,
        },
    });
    Ok((served, kek_level, ack))
}

fn entries_after(body: &Value, state: &Value, name: &str, added: &str, id: &str) -> Vec<Value> {
    if let Some(all) = body.get(name).and_then(Value::as_array) {
        return all.clone();
    }
    let mut entries = state
        .get(name)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(add) = body.get(added).filter(|v| !v.is_null()) {
        entries.retain(|entry| entry.get(id) != add.get(id));
        entries.push(add.clone());
    }
    if body.get("eventType").and_then(Value::as_str) == Some("container.revoke") {
        let sub_id = body.get("subjectId");
        entries.retain(|entry| entry.get(id) != sub_id);
    }
    entries
}

pub(crate) fn derive_next_container_bundle(
    container_id: &str,
    org_id: &str,
    event_hash: &str,
    prev_manifest_hash: &str,
    body: &Value,
    event: &Value,
    prev_bundle: &Value,
) -> Result<Value, HttpResponse> {
    let prev_state = &prev_bundle["state"];
    let epoch = prev_bundle
        .pointer("/manifest/epoch")
        .or_else(|| prev_state.get("epoch"))
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .saturating_add(1);
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": container_id,
        "organizationId": org_id,
        "epoch": epoch,
        "previousManifestHash": prev_manifest_hash,
        "eventHash": event_hash,
        "parentContainerId": body.get("parentContainerId").unwrap_or(&prev_state["parentContainerId"]),
        "parentManifestHash": body.get("parentManifestHash").unwrap_or(&prev_state["parentManifestHash"]),
        "metadataDocumentId": prev_state["metadataDocumentId"],
        "systemSlot": prev_state["systemSlot"],
        "containerKeyEpochId": body.get("containerKeyEpochId").unwrap_or(&prev_state["containerKeyEpochId"]),
        "containerKeyPublicKey": body.get("containerKeyPublicKey").unwrap_or(&prev_state["containerKeyPublicKey"]),
        "directGrants": entries_after(body, prev_state, "directGrants", "grant", "subjectId"),
        "referencedPrincipalHeads": entries_after(body, prev_state, "referencedPrincipalHeads", "referencedPrincipalHead", "principalId"),
        "referencedUserDeviceHeads": entries_after(body, prev_state, "referencedUserDeviceHeads", "referencedUserDeviceHead", "userId"),
    }))
    .map_err(|e| json_response(400, &json!({ "code": "invalid_request", "error": e.to_string() })))?;
    Ok(json!({
        "event": { "body": body, "event": event, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    }))
}

pub(crate) fn build_manifest_history(
    prev_manifest_hash: &str,
    prev_proj: &SimSignedProjection,
    prev_kek: &Value,
    include_old_ancestors: bool,
) -> Vec<Value> {
    let mut history = vec![Value::String(prev_manifest_hash.to_owned())];
    for h in prev_kek
        .get("containerManifestHistory")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if !history.contains(h) {
            history.push(h.clone());
        }
    }
    if include_old_ancestors {
        let path = prev_proj
            .projection
            .get("path")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let prev_end = path.len().saturating_sub(1);
        for h in path.iter().take(prev_end) {
            if !history.contains(h) {
                history.push(h.clone());
            }
        }
        for anc_kek in prev_proj
            .projection
            .get("containerKeks")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .take(prev_end)
        {
            for h in anc_kek
                .get("containerManifestHistory")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if !history.contains(h) {
                    history.push(h.clone());
                }
            }
        }
    }
    history
}

/// Builds a container's signed projection from its optional parent and optional prior projection.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_updated_container_projection(
    srv: &SimServer,
    cid: &str,
    org_id: &str,
    parent_id: Option<&str>,
    metadata_doc_id: &str,
    next_hash: &str,
    served: Value,
    kek_level: Value,
    prev_proj: Option<&SimSignedProjection>,
) -> SimSignedProjection {
    let parent_proj = parent_id.and_then(|pid| srv.projections.containers.get(pid));
    let mut path = parent_proj
        .and_then(|p| p.projection.get("path").and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();
    path.push(Value::String(next_hash.to_owned()));
    let mut keks = parent_proj
        .and_then(|p| p.projection.get("containerKeks").and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();
    keks.push(kek_level);
    let mut bundles = prev_proj.map(|p| p.bundles.clone()).unwrap_or_default();
    if let Some(p) = parent_proj {
        for (k, v) in &p.bundles {
            bundles.insert(k.clone(), v.clone());
        }
    }
    bundles.insert(next_hash.to_owned(), served);
    SimSignedProjection {
        organization_id: org_id.to_owned(),
        projection: json!({
            "containerId": cid,
            "organizationId": org_id,
            "parentContainerId": parent_id,
            "metadataDocumentId": metadata_doc_id,
            "path": path,
            "containerKeks": keks,
        }),
        bundles,
    }
}

/// Refreshes cached child container projections and document `authorizingContainerPaths`
/// + `documentKekTargets` after `updated_cid`'s projection advances.
pub(crate) fn refresh_dependent_projections(srv: &mut SimServer, updated_cid: &str) {
    let Some(updated_proj) = srv.projections.containers.get(updated_cid).cloned() else {
        return;
    };
    for doc_proj in srv.projections.documents.values_mut() {
        let mut changed = false;
        if let Some(paths) = doc_proj
            .projection
            .get_mut("authorizingContainerPaths")
            .and_then(Value::as_array_mut)
        {
            for entry in paths.iter_mut() {
                if entry.get("containerId").and_then(Value::as_str) == Some(updated_cid) {
                    *entry = updated_proj.projection.clone();
                    changed = true;
                }
            }
        }
        if changed {
            for (k, v) in &updated_proj.bundles {
                doc_proj.bundles.insert(k.clone(), v.clone());
            }
            rebuild_document_kek_targets(&mut doc_proj.projection);
        }
    }
    let direct_children: Vec<String> = srv
        .containers
        .values()
        .filter(|c| c.parent_id.as_deref() == Some(updated_cid))
        .map(|c| c.id.clone())
        .collect();
    for child_id in direct_children {
        rebase_child_projection(srv, &child_id, &updated_proj);
        refresh_dependent_projections(srv, &child_id);
    }
}

fn rebase_child_projection(srv: &mut SimServer, child_id: &str, parent_proj: &SimSignedProjection) {
    let Some(child_proj) = srv.projections.containers.get_mut(child_id) else {
        return;
    };
    let leaf_hash = child_proj
        .projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .cloned();
    let leaf_kek = child_proj
        .projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .cloned();
    let (Some(lh), Some(lk)) = (leaf_hash, leaf_kek) else {
        return;
    };
    let mut path = parent_proj
        .projection
        .get("path")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    path.push(lh);
    let mut keks = parent_proj
        .projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    keks.push(lk);
    if let Some(obj) = child_proj.projection.as_object_mut() {
        obj.insert("path".to_owned(), Value::Array(path));
        obj.insert("containerKeks".to_owned(), Value::Array(keks));
    }
    for (k, v) in &parent_proj.bundles {
        child_proj.bundles.insert(k.clone(), v.clone());
    }
}

fn rebuild_document_kek_targets(doc_projection: &mut Value) {
    let doc_id = doc_projection
        .get("documentId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let manifest_hash = doc_projection
        .get("documentManifest")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let mut rows: Vec<(String, String, String, u64)> = Vec::new();
    for path_proj in doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let (Some(cid), Some(leaf_kek)) = (
            path_proj.get("containerId").and_then(Value::as_str),
            path_proj
                .get("containerKeks")
                .and_then(Value::as_array)
                .and_then(|a| a.last()),
        ) else {
            continue;
        };
        let mh = leaf_kek
            .get("accessManifestHash")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let ep_id = leaf_kek
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let ep = leaf_kek
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(1);
        rows.push((cid.to_owned(), mh.to_owned(), ep_id.to_owned(), ep));
    }
    tearleads_core::canonical::sort_stable_by(&mut rows, |a, b| {
        compare_canonical_strings(&a.0, &b.0)
    });
    let targets: Vec<Value> = rows
        .iter()
        .map(|(cid, mh, ep_id, ep)| {
            json!({
                "containerId": cid,
                "containerManifestHash": mh,
                "containerKeyEpochId": ep_id,
                "containerKeyEpoch": ep,
            })
        })
        .collect();
    let target_hash = compute_document_content_key_target_hash(&Value::Array(targets.clone()))
        .unwrap_or_default();
    let linked_mhs: Vec<Value> = rows.iter().map(|r| Value::String(r.1.clone())).collect();
    let linked_ep_ids: Vec<Value> = rows.iter().map(|r| Value::String(r.2.clone())).collect();
    if let Some(obj) = doc_projection.as_object_mut() {
        obj.insert(
            "documentKekTargets".to_owned(),
            document_kek_targets_json(
                &doc_id,
                &manifest_hash,
                &target_hash,
                &linked_mhs,
                &linked_ep_ids,
                &targets,
            ),
        );
    }
}

/// Ensures every active descendant container has a carried `container.rekey` entry.
pub(crate) fn check_carried_rekey_coverage(
    descendants: &[String],
    carried: &[Value],
) -> Result<(), HttpResponse> {
    let carried_ids: BTreeSet<&str> = carried
        .iter()
        .filter_map(|item| item.pointer("/event/objectId").and_then(Value::as_str))
        .collect();
    if descendants
        .iter()
        .any(|cid| !carried_ids.contains(cid.as_str()))
    {
        return Err(json_response(
            409,
            &json!({
                "code": "container_descendant_rekeys_required",
                "error": "descendant rekeys required",
                "requiredContainerIds": descendants,
            }),
        ));
    }
    Ok(())
}
