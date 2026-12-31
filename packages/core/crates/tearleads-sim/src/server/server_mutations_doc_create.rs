//! Verified `POST /documents` creation handler and shared manifest/projection
//! derivation helpers for [`SimServer`].

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_engine::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use tearleads_engine::sync::mutations::derive_document_link_set_manifest_from_state;
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};

use crate::server_http::{audit_org_access, json_response};
use crate::server_http_docs::apply_outgoing_updates;
use crate::server_mutations_docs::normalize_ckb_fields;
use crate::server_projections::{
    CreatedDocumentRecord, DocManifestDerivationInput, SimSignedProjection,
};
use crate::server_types::{SimServer, SimServerDocument};
use crate::server_verify::{
    require_container_access_and_head, verify_outgoing_updates_auth_and_headers,
    verify_signed_access_event,
};

pub(crate) fn handle_create_document(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req_body: &Value,
    now_iso: &str,
) -> HttpResponse {
    let seed_updates = req_body
        .pointer("/initialSync/outgoingUpdates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let ack = match create_and_store_document(
        srv,
        device_id,
        authed_user,
        req_body,
        None,
        &seed_updates,
        now_iso,
    ) {
        Ok(ack) => ack,
        Err(resp) => return resp,
    };
    let doc_id = ack.get("id").and_then(Value::as_str).unwrap_or_default();
    let container_id = req_body
        .pointer("/body/containerId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    srv.hint_document_mutation(doc_id, &[container_id], "document.link", device_id);
    json_response(200, &ack)
}

pub(crate) fn create_and_store_document(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    doc_req: &Value,
    expected_doc_id: Option<&str>,
    seed_updates: &[Value],
    now_iso: &str,
) -> Result<Value, HttpResponse> {
    let doc_ev = verify_signed_access_event(
        srv,
        authed_user,
        "document",
        expected_doc_id,
        "document.link",
        doc_req.get("event").unwrap_or(&Value::Null),
        doc_req.get("body").unwrap_or(&Value::Null),
    )?;
    let (doc_id, org_id) = (doc_ev.object_id, doc_ev.organization_id);
    audit_org_access(srv, device_id, &org_id);
    if srv.documents.contains_key(&doc_id) {
        return Err(json_response(
            409,
            &json!({
                "code": "document_manifest_already_exists",
                "error": "Document already exists",
            }),
        ));
    }
    let body = &doc_req["body"];
    let container_id = body
        .get("containerId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let ctr_proj = validate_doc_create_container(srv, container_id, &org_id, authed_user, body)?;
    let (manifest_hash, served, bundle_digest) =
        derive_doc_manifest_and_bundle(&DocManifestDerivationInput {
            doc_id: &doc_id,
            org_id: &org_id,
            epoch: 1,
            prev_hash: None,
            event_hash: &doc_ev.event_hash,
            linked_ids: &[container_id.to_owned()],
            body,
            event: &doc_req["event"],
            expected_hash: doc_req.get("expectedManifestHash").and_then(Value::as_str),
        })?;
    let mut ckb = doc_req
        .get("contentKeyBundle")
        .cloned()
        .unwrap_or(Value::Null);
    let target_hash = normalize_ckb_fields(&mut ckb, &doc_id);
    insert_created_document(
        srv,
        &doc_id,
        &org_id,
        container_id,
        CreatedDocumentRecord {
            hashes: (&manifest_hash, &target_hash),
            served,
            ckb: &ckb,
            ctr_proj,
            now_iso,
        },
    );

    let mut ack = json!({
        "id": doc_id,
        "bundleDigest": bundle_digest,
        "contentKeyEpoch": 1,
        "eventHash": doc_ev.event_hash,
        "manifestHash": manifest_hash,
        "targetHash": target_hash,
        "createdAt": now_iso,
    });
    apply_doc_initial_sync(
        srv,
        &doc_id,
        device_id,
        authed_user,
        seed_updates,
        now_iso,
        &mut ack,
    )?;
    srv.touch_document(&doc_id, now_iso);
    Ok(ack)
}

fn insert_created_document(
    srv: &mut SimServer,
    doc_id: &str,
    org_id: &str,
    container_id: &str,
    record: CreatedDocumentRecord<'_>,
) {
    let CreatedDocumentRecord {
        hashes: (manifest_hash, target_hash),
        served,
        ckb,
        ctr_proj,
        now_iso,
    } = record;
    let mut bundles = ctr_proj.bundles;
    bundles.insert(manifest_hash.to_owned(), served);
    let doc_proj = SimSignedProjection {
        organization_id: org_id.to_owned(),
        projection: json!({
            "documentId": doc_id,
            "organizationId": org_id,
            "documentManifest": manifest_hash,
            "documentManifestHistory": [],
            "documentContainerManifestHistory": [],
            "documentManifestContainerPaths": [ctr_proj.projection.get("path").unwrap_or(&Value::Null)],
            "authorizingContainerPaths": [ctr_proj.projection],
            "linkedContainerPublicPaths": [],
            "documentKekTargets": build_doc_kek_targets(doc_id, manifest_hash, ckb),
            "contentKeyBundle": ckb,
        }),
        bundles,
    };
    srv.documents.insert(
        doc_id.to_owned(),
        SimServerDocument {
            id: doc_id.to_owned(),
            organization_id: org_id.to_owned(),
            linked_container_ids: vec![container_id.to_owned()],
            manifest_hash: manifest_hash.to_owned(),
            target_hash: target_hash.to_owned(),
            content_key_epoch: 1,
            historical_content_key_bundles: Vec::new(),
            access_epoch: 1,
            updates: Vec::new(),
            update_ids: BTreeSet::new(),
            latest_version_vector: String::new(),
            purge_proof: None,
            updated_at: now_iso.to_owned(),
            discovery_order: 0,
        },
    );
    srv.projections
        .documents
        .insert(doc_id.to_owned(), doc_proj);
    if let Some(tombs) = srv.document_unlink_tombstones.get_mut(container_id) {
        tombs.remove(doc_id);
    }
}

fn apply_doc_initial_sync(
    srv: &mut SimServer,
    doc_id: &str,
    device_id: &str,
    authed_user: &str,
    seed_updates: &[Value],
    now_iso: &str,
    ack: &mut Value,
) -> Result<(), HttpResponse> {
    if seed_updates.is_empty() {
        return Ok(());
    }
    if let Err(resp) =
        verify_outgoing_updates_auth_and_headers(srv, doc_id, authed_user, 1, seed_updates)
    {
        srv.documents.remove(doc_id);
        srv.projections.documents.remove(doc_id);
        return Err(resp);
    }
    let pushed = apply_outgoing_updates(
        srv,
        doc_id,
        device_id,
        authed_user,
        1,
        seed_updates,
        now_iso,
    );
    if let Some(obj) = ack.as_object_mut() {
        obj.insert(
            "initialSync".to_owned(),
            json!({
                "acceptedOutgoingUpdateIds": pushed.accepted,
                "commitLsn": pushed.commit_lsn,
            }),
        );
    }
    Ok(())
}

fn validate_doc_create_container(
    srv: &mut SimServer,
    container_id: &str,
    org_id: &str,
    authed_user: &str,
    body: &Value,
) -> Result<SimSignedProjection, HttpResponse> {
    require_container_access_and_head(
        srv,
        container_id,
        org_id,
        authed_user,
        Some("write"),
        body.get("containerManifestHash").and_then(Value::as_str),
        true,
    )?;
    srv.projections
        .containers
        .get(container_id)
        .cloned()
        .ok_or_else(|| {
            json_response(
                404,
                &json!({ "code": "container_not_found", "error": "missing proj" }),
            )
        })
}

pub(crate) fn derive_doc_manifest_and_bundle(
    input: &DocManifestDerivationInput<'_>,
) -> Result<(String, Value, String), HttpResponse> {
    let DocManifestDerivationInput {
        doc_id,
        org_id,
        epoch,
        prev_hash,
        event_hash,
        linked_ids,
        body,
        event,
        expected_hash,
    } = *input;
    let err400 = |e: String| json_response(400, &json!({ "code": "invalid_request", "error": e }));
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": doc_id,
        "organizationId": org_id,
        "epoch": epoch,
        "previousManifestHash": prev_hash,
        "eventHash": event_hash,
        "linkedContainerIds": linked_ids,
    }))
    .map_err(|e| err400(e.to_string()))?;
    if expected_hash.is_some_and(|want| derived.manifest_hash != want) {
        return Err(err400("expectedManifestHash mismatch".to_owned()));
    }
    let full = json!({
        "event": { "body": body, "event": event, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let served = to_served_access_manifest_bundle(&full).map_err(|e| err400(e.to_string()))?;
    let digest =
        compute_access_manifest_bundle_digest(&served).map_err(|e| err400(e.to_string()))?;
    Ok((derived.manifest_hash, served, digest))
}

pub(crate) fn build_doc_kek_targets(doc_id: &str, manifest_hash: &str, ckb: &Value) -> Value {
    let target_hash = ckb
        .get("targetHash")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let targets_in = ckb
        .get("targets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut linked_mhs = Vec::with_capacity(targets_in.len());
    let mut linked_ep_ids = Vec::with_capacity(targets_in.len());
    let mut target_refs = Vec::with_capacity(targets_in.len());
    for t in &targets_in {
        let mh = t
            .get("containerManifestHash")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let ep_id = t
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        linked_mhs.push(Value::String(mh.to_owned()));
        linked_ep_ids.push(Value::String(ep_id.to_owned()));
        target_refs.push(json!({
            "containerId": t["containerId"],
            "containerManifestHash": mh,
            "containerKeyEpochId": ep_id,
            "containerKeyEpoch": t["containerKeyEpoch"],
        }));
    }
    document_kek_targets_json(
        doc_id,
        manifest_hash,
        target_hash,
        &linked_mhs,
        &linked_ep_ids,
        &target_refs,
    )
}

/// Formats a `documentKekTargets` projection entry.
pub(crate) fn document_kek_targets_json(
    doc_id: &str,
    manifest_hash: &str,
    target_hash: &str,
    linked_mhs: &[Value],
    linked_ep_ids: &[Value],
    targets: &[Value],
) -> Value {
    json!({
        "documentId": doc_id,
        "linkSetManifestHash": manifest_hash,
        "documentKeyTargetHash": target_hash,
        "linkedContainerManifestHashes": linked_mhs,
        "linkedContainerKeyEpochIds": linked_ep_ids,
        "targets": targets,
    })
}

/// Validates a `POST /documents/:id/{link,unlink}` request's `contentKeyBundle`
/// epoch progression and `targetHash` against the server's live container heads
/// (matching `documentContentKeyEpochPlan.ts`).
pub(crate) fn validate_link_set_content_key_bundle(
    srv: &SimServer,
    doc: &SimServerDocument,
    next_linked: &[String],
    is_link: bool,
    req_ckb: &Value,
) -> Result<(u32, String), HttpResponse> {
    let bad = |status: u16, code: &str, msg: &str| {
        json_response(status, &json!({ "code": code, "error": msg }))
    };
    let Some(ckb_obj) = req_ckb.as_object() else {
        return Err(bad(400, "invalid_request", "contentKeyBundle is required"));
    };
    let Some(req_ep_u64) = ckb_obj
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
    else {
        return Err(bad(400, "invalid_request", "invalid contentKeyEpoch"));
    };
    let expected_target_hash = compute_live_link_set_target_hash(srv, next_linked)
        .ok_or_else(|| bad(409, "document_mutation_state_stale", "missing target heads"))?;
    let mut req_target_rows: Vec<(String, Value)> = ckb_obj
        .get("targets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|t| {
            let cid = t
                .get("containerId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            (
                cid.to_owned(),
                json!({
                    "containerId": cid,
                    "containerManifestHash": t["containerManifestHash"],
                    "containerKeyEpochId": t["containerKeyEpochId"],
                    "containerKeyEpoch": t["containerKeyEpoch"],
                }),
            )
        })
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut req_target_rows, |a, b| {
        compare_canonical_strings(&a.0, &b.0)
    });
    let req_targets: Vec<Value> = req_target_rows.into_iter().map(|(_, v)| v).collect();
    let req_target_hash = compute_document_content_key_target_hash(&Value::Array(req_targets))
        .map_err(|e| bad(400, "invalid_request", &e.to_string()))?;
    if req_target_hash != expected_target_hash
        || ckb_obj
            .get("targetHash")
            .and_then(Value::as_str)
            .is_some_and(|declared| declared != expected_target_hash)
    {
        return Err(bad(
            409,
            "document_sync_state_stale",
            "contentKeyBundle targetHash does not match current linked containers",
        ));
    }
    let latest = u64::from(doc.content_key_epoch);
    let current_targets_fresh = is_link && existing_doc_targets_are_current(srv, doc);
    let conflict = |msg: &str| json_response(409, &json!({ "error": msg }));
    if req_ep_u64 < latest {
        return Err(conflict("Document content key epoch is stale"));
    }
    if req_ep_u64 > latest {
        if req_ep_u64 != latest + 1 {
            return Err(json_response(
                400,
                &json!({ "error": "Document content key epoch must advance by 1" }),
            ));
        }
        if current_targets_fresh {
            return Err(conflict("Document link cannot rotate the content key"));
        }
    } else if !current_targets_fresh {
        return Err(conflict(
            "Document content key epoch must rotate after target key material changes",
        ));
    }
    let next_ep = u32::try_from(req_ep_u64)
        .map_err(|_| bad(400, "invalid_request", "contentKeyEpoch out of range"))?;
    Ok((next_ep, expected_target_hash))
}

fn compute_live_link_set_target_hash(srv: &SimServer, linked_ids: &[String]) -> Option<String> {
    let mut rows: Vec<(String, Value)> = Vec::with_capacity(linked_ids.len());
    for cid in linked_ids {
        let proj = srv.projections.containers.get(cid)?;
        let leaf = proj
            .projection
            .get("containerKeks")
            .and_then(Value::as_array)
            .and_then(|a| a.last())?;
        rows.push((
            cid.clone(),
            json!({
                "containerId": cid,
                "containerManifestHash": leaf["accessManifestHash"],
                "containerKeyEpochId": leaf["containerKeyEpochId"],
                "containerKeyEpoch": leaf["containerKeyEpoch"],
            }),
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut rows, |a, b| {
        compare_canonical_strings(&a.0, &b.0)
    });
    let vals: Vec<Value> = rows.into_iter().map(|(_, v)| v).collect();
    compute_document_content_key_target_hash(&Value::Array(vals)).ok()
}

fn existing_doc_targets_are_current(srv: &SimServer, doc: &SimServerDocument) -> bool {
    let Some(live_hash) = compute_live_link_set_target_hash(srv, &doc.linked_container_ids) else {
        return false;
    };
    doc.target_hash == live_hash
}
