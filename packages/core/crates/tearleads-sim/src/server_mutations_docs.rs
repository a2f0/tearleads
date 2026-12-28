//! Verified client-initiated document link-set mutations
//! (`POST /documents/:id/link`, `/unlink`) and synced content-key bundle
//! epoch-race enforcement (`409 document_sync_state_stale`) for [`SimServer`].

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::canonical::compare_canonical_strings;

use crate::server_access::user_can_write_document;
use crate::server_http::{audit_org_access, json_response};
use crate::server_mutations_doc_create::{
    build_doc_kek_targets, derive_doc_manifest_and_bundle, validate_link_set_content_key_bundle,
};
use crate::server_types::{SimServer, SimServerDocument};
use crate::server_verify::{
    require_container_access_and_head, require_org_and_manifest_head, verify_signed_access_event,
};

pub(crate) fn handle_document_link_set(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    doc_id: &str,
    is_link: bool,
    req_body: &Value,
    now_iso: &str,
) -> HttpResponse {
    let event_type = if is_link {
        "document.link"
    } else {
        "document.unlink"
    };
    let verified = match verify_signed_access_event(
        srv,
        authed_user,
        "document",
        Some(doc_id),
        event_type,
        req_body.get("event").unwrap_or(&Value::Null),
        req_body.get("body").unwrap_or(&Value::Null),
    ) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let body = &req_body["body"];
    let target_cid = body
        .get("containerId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let (doc, next_linked) = match validate_link_set_request(
        srv,
        device_id,
        authed_user,
        doc_id,
        &verified.organization_id,
        target_cid,
        is_link,
        verified.previous_manifest_hash.as_deref(),
        body,
    ) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    let next_epoch = u64::try_from(doc.access_epoch)
        .unwrap_or(1)
        .saturating_add(1);
    let (next_hash, served, bundle_digest) = match derive_doc_manifest_and_bundle(
        doc_id,
        &doc.organization_id,
        next_epoch,
        Some(&doc.manifest_hash),
        &verified.event_hash,
        &next_linked,
        body,
        &req_body["event"],
        req_body.get("expectedManifestHash").and_then(Value::as_str),
    ) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    let req_ckb = req_body.get("contentKeyBundle").unwrap_or(&Value::Null);
    let (next_ck_epoch, next_target_hash) =
        match validate_link_set_content_key_bundle(srv, &doc, &next_linked, is_link, req_ckb) {
            Ok(res) => res,
            Err(resp) => return resp,
        };
    commit_document_link_set_update(
        srv,
        device_id,
        doc_id,
        target_cid,
        is_link,
        event_type,
        &next_hash,
        &next_linked,
        served,
        req_ckb,
        next_ck_epoch,
        &next_target_hash,
        now_iso,
    );
    json_response(
        200,
        &json!({
            "id": doc_id,
            "bundleDigest": bundle_digest,
            "contentKeyEpoch": next_ck_epoch,
            "eventHash": verified.event_hash,
            "manifestHash": next_hash,
            "targetHash": next_target_hash,
        }),
    )
}

#[allow(clippy::too_many_arguments)]
fn commit_document_link_set_update(
    srv: &mut SimServer,
    device_id: &str,
    doc_id: &str,
    target_cid: &str,
    is_link: bool,
    event_type: &str,
    next_hash: &str,
    next_linked: &[String],
    served: Value,
    req_ckb: &Value,
    next_ck_epoch: u32,
    next_target_hash: &str,
    now_iso: &str,
) {
    let prev_ckb = srv
        .projections
        .documents
        .get(doc_id)
        .and_then(|p| p.projection.get("contentKeyBundle"))
        .cloned();
    update_stored_doc_projection_for_link_set(
        srv, doc_id, target_cid, is_link, next_hash, served, req_ckb,
    );
    if let Some(d) = srv.documents.get_mut(doc_id) {
        record_historical_ckb(d, prev_ckb, next_ck_epoch);
        d.linked_container_ids = next_linked.to_vec();
        next_hash.clone_into(&mut d.manifest_hash);
        next_target_hash.clone_into(&mut d.target_hash);
        d.content_key_epoch = next_ck_epoch;
        d.access_epoch = d.access_epoch.saturating_add(1);
    }
    let mut affected = next_linked.to_vec();
    if !affected.iter().any(|id| id == target_cid) {
        affected.push(target_cid.to_owned());
    }
    srv.touch_document(doc_id, now_iso);
    if is_link {
        if let Some(tombs) = srv.document_unlink_tombstones.get_mut(target_cid) {
            tombs.remove(doc_id);
        }
    } else {
        let tomb_order = srv.alloc_seq();
        srv.document_unlink_tombstones
            .entry(target_cid.to_owned())
            .or_default()
            .insert(doc_id.to_owned(), (tomb_order, now_iso.to_owned()));
        srv.touch_container(target_cid, now_iso);
    }
    srv.hint_document_mutation(doc_id, &affected, event_type, device_id);
}

/// Enforces epoch-race consistency on `POST /documents/:id/sync` (returning
/// `409 document_sync_state_stale` if a racing writer already rotated the
/// document's `contentKeyEpoch` or a stale bundle must be healed first).
pub(crate) fn validate_sync_content_key_epoch(
    srv: &SimServer,
    doc_id: &str,
    request_content_key_epoch: u64,
    req_bundle: Option<&Value>,
    has_outgoing: bool,
) -> Result<(), HttpResponse> {
    let Some(doc) = srv.documents.get(doc_id) else {
        return Ok(());
    };
    let stale = |msg: &str| {
        json_response(
            409,
            &json!({ "code": "document_sync_state_stale", "error": msg }),
        )
    };
    let expected_target = srv
        .projections
        .documents
        .get(doc_id)
        .and_then(|p| {
            p.projection
                .pointer("/documentKekTargets/documentKeyTargetHash")
        })
        .and_then(Value::as_str);
    if let Some(bundle) = req_bundle {
        if !has_outgoing {
            return Err(json_response(
                400,
                &json!({
                    "code": "invalid_request",
                    "error": "Content key bundles require outgoing document writes",
                }),
            ));
        }
        let Some(bundle_epoch) = bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
        else {
            return Err(json_response(
                400,
                &json!({ "code": "invalid_request", "error": "invalid contentKeyBundle epoch" }),
            ));
        };
        if bundle_epoch != request_content_key_epoch {
            return Err(json_response(
                400,
                &json!({
                    "code": "invalid_request",
                    "error": "Content key bundle does not match sync request",
                }),
            ));
        }
        if bundle_epoch != u64::from(doc.content_key_epoch).saturating_add(1) {
            return Err(stale("concurrent contentKeyBundle epoch conflict"));
        }
        if let Some(want_th) = expected_target
            && bundle.get("targetHash").and_then(Value::as_str) != Some(want_th)
        {
            return Err(stale(
                "contentKeyBundle targetHash disagrees with container head",
            ));
        }
        return Ok(());
    }
    if has_outgoing && request_content_key_epoch != u64::from(doc.content_key_epoch) {
        return Err(stale("outgoing update contentKeyEpoch is stale"));
    }
    if has_outgoing
        && let Some(want_th) = expected_target
        && !doc.target_hash.is_empty()
        && doc.target_hash != want_th
    {
        return Err(stale("document contentKeyBundle requires rotation"));
    }
    Ok(())
}

/// Persists a validated client-healed `contentKeyBundle` carried by `POST /documents/:id/sync`.
pub(crate) fn apply_synced_content_key_bundle(
    srv: &mut SimServer,
    doc_id: &str,
    req_bundle: &Value,
) {
    let Some(next_epoch) = req_bundle
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .and_then(|e| u32::try_from(e).ok())
        .filter(|&e| e >= 1)
    else {
        return;
    };
    let mut stored = req_bundle.clone();
    let target_hash = normalize_ckb_fields(&mut stored, doc_id);
    let prev_bundle = srv
        .projections
        .documents
        .get(doc_id)
        .and_then(|p| p.projection.get("contentKeyBundle"))
        .cloned();
    if let Some(doc) = srv.documents.get_mut(doc_id) {
        record_historical_ckb(doc, prev_bundle, next_epoch);
        doc.content_key_epoch = next_epoch;
        if !target_hash.is_empty() {
            doc.target_hash = target_hash;
        }
    }
    if let Some(proj) = srv.projections.documents.get_mut(doc_id)
        && let Some(obj) = proj.projection.as_object_mut()
    {
        obj.insert("contentKeyBundle".to_owned(), stored);
    }
}

pub(crate) fn normalize_ckb_fields(ckb: &mut Value, doc_id: &str) -> String {
    let target_hash = ckb
        .get("targetHash")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if let Some(obj) = ckb.as_object_mut() {
        obj.insert("documentId".to_owned(), Value::String(doc_id.to_owned()));
        obj.entry("predecessorBridge".to_owned())
            .or_insert(Value::Null);
        obj.entry("sealedKeyring".to_owned()).or_insert(Value::Null);
    }
    target_hash
}

fn record_historical_ckb(doc: &mut SimServerDocument, prev: Option<Value>, next_epoch: u32) {
    if let Some(prev) = prev
        && prev
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .is_some_and(|ep| ep < u64::from(next_epoch))
        && !doc
            .historical_content_key_bundles
            .iter()
            .any(|b| b.get("contentKeyEpoch") == prev.get("contentKeyEpoch"))
    {
        doc.historical_content_key_bundles.push(prev);
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_link_set_request(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    doc_id: &str,
    event_org_id: &str,
    target_cid: &str,
    is_link: bool,
    prev_hash: Option<&str>,
    body: &Value,
) -> Result<(SimServerDocument, Vec<String>), HttpResponse> {
    let Some(doc) = srv.documents.get(doc_id).cloned() else {
        return Err(json_response(
            404,
            &json!({ "code": "document_not_found", "error": "missing" }),
        ));
    };
    if srv.is_metadata_document(doc_id) {
        return Err(json_response(
            409,
            &json!({ "error": "Metadata document links cannot be modified" }),
        ));
    }
    audit_org_access(srv, device_id, &doc.organization_id);
    require_org_and_manifest_head(
        srv,
        &doc.organization_id,
        event_org_id,
        &doc.manifest_hash,
        prev_hash,
        None,
    )?;
    if !user_can_write_document(srv, &doc, authed_user) {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "Forbidden" }),
        ));
    }
    require_container_access_and_head(
        srv,
        target_cid,
        &doc.organization_id,
        authed_user,
        is_link.then_some("write"),
        body.get("containerManifestHash").and_then(Value::as_str),
        true,
    )?;
    let mut next_linked = doc.linked_container_ids.clone();
    let already_linked = next_linked.iter().any(|id| id == target_cid);
    if is_link {
        if already_linked {
            return Err(json_response(
                409,
                &json!({ "error": "Document is already linked to container" }),
            ));
        }
        next_linked.push(target_cid.to_owned());
    } else {
        if !already_linked {
            return Err(json_response(
                409,
                &json!({ "error": "Document is not linked to container" }),
            ));
        }
        next_linked.retain(|id| id != target_cid);
        if next_linked.is_empty() {
            return Err(json_response(
                409,
                &json!({ "error": "Cannot unlink the last linked container" }),
            ));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut next_linked, |a, b| {
        compare_canonical_strings(a, b)
    });
    Ok((doc, next_linked))
}

fn update_stored_doc_projection_for_link_set(
    srv: &mut SimServer,
    doc_id: &str,
    target_cid: &str,
    is_link: bool,
    next_manifest_hash: &str,
    served: Value,
    req_ckb: &Value,
) {
    let target_proj = srv.projections.containers.get(target_cid).cloned();
    let Some(doc_proj) = srv.projections.documents.get_mut(doc_id) else {
        return;
    };
    let prev_manifest = doc_proj
        .projection
        .get("documentManifest")
        .cloned()
        .unwrap_or(Value::Null);
    let mut history = doc_proj
        .projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !prev_manifest.is_null() {
        history.push(prev_manifest);
    }
    let mut auth_paths = doc_proj
        .projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if is_link {
        if let Some(ref tp) = target_proj
            && !auth_paths
                .iter()
                .any(|p| p.get("containerId").and_then(Value::as_str) == Some(target_cid))
        {
            auth_paths.push(tp.projection.clone());
        }
    } else {
        auth_paths.retain(|p| p.get("containerId").and_then(Value::as_str) != Some(target_cid));
    }
    let mut manifest_paths = doc_proj
        .projection
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(ref tp) = target_proj
        && let Some(p) = tp.projection.get("path")
    {
        manifest_paths.push(p.clone());
    }
    let mut merged_ckb = req_ckb.clone();
    if let Some(obj) = merged_ckb.as_object_mut() {
        obj.insert("documentId".to_owned(), Value::String(doc_id.to_owned()));
        if let Some(prev_ckb) = doc_proj
            .projection
            .get("contentKeyBundle")
            .and_then(Value::as_object)
        {
            for field in [
                "signedBundle",
                "bundleHash",
                "predecessorBridge",
                "sealedKeyring",
            ] {
                if !obj.contains_key(field)
                    && let Some(val) = prev_ckb.get(field)
                {
                    obj.insert(field.to_owned(), val.clone());
                }
            }
        }
    }
    let kek_targets = build_doc_kek_targets(doc_id, next_manifest_hash, &merged_ckb);
    if let Some(obj) = doc_proj.projection.as_object_mut() {
        for (field, val) in [
            (
                "documentManifest",
                Value::String(next_manifest_hash.to_owned()),
            ),
            ("documentManifestHistory", Value::Array(history)),
            ("authorizingContainerPaths", Value::Array(auth_paths)),
            (
                "documentManifestContainerPaths",
                Value::Array(manifest_paths),
            ),
            ("contentKeyBundle", merged_ckb),
            ("documentKekTargets", kek_targets),
        ] {
            obj.insert(field.to_owned(), val);
        }
    }
    if let Some(tp) = target_proj {
        for (k, v) in tp.bundles {
            doc_proj.bundles.insert(k, v);
        }
    }
    doc_proj
        .bundles
        .insert(next_manifest_hash.to_owned(), served);
}
