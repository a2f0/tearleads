//! Simulated attachment binding/detach, listing, and blob download HTTP routes.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpRequest, HttpResponse};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;

use crate::server_access::{authorize_doc_sync_access, user_can_read_document};
use crate::server_http::{SIM_R2_ORIGIN, audit_org_access, json_response};
use crate::server_http_blobs::maybe_tamper_blob_bytes;
use crate::server_types::{SimAttachmentBinding, SimServer};

fn audit_and_authorize_doc_write(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    doc_id: &str,
) -> Result<(), HttpResponse> {
    if let Some(org) = srv.documents.get(doc_id).map(|d| d.organization_id.clone()) {
        audit_org_access(srv, device_id, &org);
    }
    authorize_doc_sync_access(srv, doc_id, authed_user, true)
}

pub(crate) fn handle_bind(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
    path: &str,
) -> HttpResponse {
    let blob_id = path
        .strip_prefix("/blobs/")
        .and_then(|s| s.strip_suffix("/attachment-bindings"))
        .unwrap_or("");
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let doc_id = body
        .get("body")
        .and_then(|b| b.get("documentId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Err(resp) = audit_and_authorize_doc_write(srv, device_id, authed_user, doc_id) {
        return resp;
    }
    if let Some(c) = srv.faults.inject_attachment_stale.get_mut(device_id)
        && *c > 0
    {
        *c -= 1;
        return json_response(
            409,
            &json!({ "code": "attachment_access_state_stale", "error": "injected stale" }),
        );
    }
    if let Some(c) = srv.faults.inject_attachment_doc_changed.get_mut(device_id)
        && *c > 0
    {
        *c -= 1;
        return json_response(
            409,
            &json!({ "code": "attachment_document_changed", "error": "injected doc changed" }),
        );
    }

    let stage_id = body
        .get("stagedBlob")
        .and_then(|sb| sb.get("stageId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let assembled = {
        let Some(stage) = srv.stages.get_mut(stage_id) else {
            return json_response(404, &json!({ "code": "multipart_blob_stage_not_found" }));
        };
        let mut buf = Vec::new();
        for (bytes, _) in stage.parts.values() {
            buf.extend_from_slice(bytes);
        }
        stage.promoted = true;
        buf
    };
    srv.blobs.insert(blob_id.to_owned(), assembled);
    let (binding, ack_json) = build_binding_and_ack(blob_id, doc_id, &body);
    srv.bindings_by_doc
        .entry(doc_id.to_owned())
        .or_default()
        .insert(binding.slot_id.clone(), binding);
    // A bind adds no update, so its hint names none.
    srv.hint_document_update(doc_id, &[], device_id);
    json_response(201, &ack_json)
}

fn str_field(val: &Value, key: &str) -> String {
    val.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn build_binding_and_ack(
    blob_id: &str,
    doc_id: &str,
    body: &Value,
) -> (SimAttachmentBinding, Value) {
    let ev = body.get("event").cloned().unwrap_or(Value::Null);
    let ev_body = body.get("body").cloned().unwrap_or(Value::Null);
    let ckb = body.get("contentKeyBundle").cloned().unwrap_or(Value::Null);
    let wh = body
        .get("stagedBlob")
        .and_then(|sb| sb.get("writeHeader"))
        .cloned()
        .unwrap_or(Value::Null);
    let event_hash = canonical_hash(&ev, KeyingHashDomain::AccessEvent);
    let write_header_hash = canonical_hash(&wh, KeyingHashDomain::WriteHeader);

    let binding_id = str_field(&ev_body, "bindingId");
    let slot_id = str_field(&ev_body, "slotId");
    let prev_binding = ev_body
        .get("expectedBindingId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let doc_mh = str_field(&ev_body, "documentManifestHash");
    let blob_mh = str_field(&wh, "accessManifestHash");
    let target_hash = str_field(&ckb, "targetHash");
    let org_id = str_field(&wh, "organizationId");
    let epoch = ckb
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .and_then(|e| u32::try_from(e).ok())
        .unwrap_or(1);

    let target_entries = extract_target_entries(&ckb);
    let (kek_targets, write_auth) = build_projection_targets(
        blob_id,
        &org_id,
        &binding_id,
        &doc_mh,
        &blob_mh,
        &target_hash,
        &target_entries,
    );
    let ack = json!({
        "bindingId": binding_id,
        "blobId": blob_id,
        "documentId": doc_id,
        "slotId": slot_id,
        "previousBindingId": prev_binding,
        "documentManifestHash": doc_mh,
        "blobAccessManifestHash": blob_mh,
        "blobKeyTargetHash": target_hash,
        "contentKeyEpoch": epoch,
        "eventHash": event_hash,
        "writeHeaderHash": write_header_hash,
    });
    let binding = SimAttachmentBinding {
        binding_id,
        blob_id: blob_id.to_owned(),
        document_id: doc_id.to_owned(),
        slot_id,
        previous_binding_id: prev_binding,
        document_manifest_hash: doc_mh,
        binding_event: json!({
            "event": ev,
            "body": ev_body,
            "eventHash": event_hash,
        }),
        write_header: wh,
        blob_kek_targets: kek_targets,
        write_authorization: write_auth,
        content_key_bundle: ckb,
        content_key_epoch: epoch,
    };
    (binding, ack)
}

fn build_projection_targets(
    blob_id: &str,
    org_id: &str,
    binding_id: &str,
    doc_mh: &str,
    blob_mh: &str,
    target_hash: &str,
    target_entries: &[Value],
) -> (Value, Value) {
    let linked_cm: Vec<String> = target_entries
        .iter()
        .filter_map(|t| t.get("containerManifestHash").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    let linked_ke: Vec<String> = target_entries
        .iter()
        .filter_map(|t| t.get("containerKeyEpochId").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    let kek_targets = json!({
        "blobId": blob_id,
        "organizationId": org_id,
        "activeBindingIds": [binding_id],
        "documentManifestHashes": [doc_mh],
        "linkedContainerManifestHashes": linked_cm,
        "linkedContainerKeyEpochIds": linked_ke,
        "targets": target_entries,
        "blobKeyTargetHash": target_hash,
        "blobAccessManifestHash": blob_mh,
    });
    let write_auth = json!({
        "blobId": blob_id,
        "organizationId": org_id,
        "activeBindingIds": [binding_id],
        "documentManifestHashes": [doc_mh],
        "linkedContainerManifestHashes": linked_cm,
        "linkedContainerKeyEpochIds": linked_ke,
        "blobKeyTargetHash": target_hash,
        "blobAccessManifestHash": blob_mh,
    });
    (kek_targets, write_auth)
}

fn extract_target_entries(ckb: &Value) -> Vec<Value> {
    ckb.get("targets")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|t| {
                    json!({
                        "bindingId": t.get("bindingId").cloned().unwrap_or(Value::Null),
                        "documentId": t.get("documentId").cloned().unwrap_or(Value::Null),
                        "containerId": t.get("containerId").cloned().unwrap_or(Value::Null),
                        "containerManifestHash": t.get("containerManifestHash").cloned().unwrap_or(Value::Null),
                        "containerKeyEpochId": t.get("containerKeyEpochId").cloned().unwrap_or(Value::Null),
                        "containerKeyEpoch": t.get("containerKeyEpoch").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn handle_detach(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
    path: &str,
) -> HttpResponse {
    let segs: Vec<&str> = path.split('/').collect();
    let blob_id = segs.get(2).copied().unwrap_or("");
    let binding_id = segs.get(4).copied().unwrap_or("");
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let doc_id = body
        .get("body")
        .and_then(|b| b.get("documentId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let slot_id = body
        .get("body")
        .and_then(|b| b.get("slotId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Err(resp) = audit_and_authorize_doc_write(srv, device_id, authed_user, doc_id) {
        return resp;
    }
    if let Some(slots) = srv.bindings_by_doc.get_mut(doc_id)
        && slots
            .get(slot_id)
            .is_some_and(|b| b.binding_id == binding_id && b.blob_id == blob_id)
    {
        slots.remove(slot_id);
        // Matches `createAttachmentDetachDocumentEvent`: hint peers with no updateIds.
        srv.hint_document_update(doc_id, &[], device_id);
    }
    json_response(
        200,
        &json!({
            "bindingId": binding_id,
            "blobId": blob_id,
            "documentId": doc_id,
            "slotId": slot_id,
            "detached": true,
        }),
    )
}

pub(crate) fn handle_list_attachments(
    srv: &SimServer,
    authed_user: &str,
    doc_id: &str,
) -> HttpResponse {
    if let Some(doc) = srv.documents.get(doc_id)
        && !user_can_read_document(srv, doc, authed_user)
    {
        return json_response(403, &json!({ "code": "forbidden", "error": "Forbidden" }));
    }
    let mut entries: Vec<Value> = srv
        .bindings_by_doc
        .get(doc_id)
        .map(|slots| slots.values().map(binding_summary_json).collect())
        .unwrap_or_default();
    if let Some(forged) = srv.faults.forged_already_bound_by_doc.get(doc_id) {
        entries.push(binding_summary_json(forged));
    }
    json_response(200, &json!({ "attachments": entries }))
}

fn binding_summary_json(b: &SimAttachmentBinding) -> Value {
    json!({
        "bindingId": b.binding_id,
        "blobId": b.blob_id,
        "slotId": b.slot_id,
        "previousBindingId": b.previous_binding_id,
        "documentManifestHash": b.document_manifest_hash,
        "bindingEvent": b.binding_event,
        "writeHeader": b.write_header,
        "blobKekTargets": b.blob_kek_targets,
        "writeAuthorization": b.write_authorization,
        "contentKeyBundle": b.content_key_bundle,
    })
}

fn authorize_blob_read(
    srv: &SimServer,
    authed_user: &str,
    blob_id: &str,
) -> Result<(), HttpResponse> {
    let bound_doc_ids: Vec<&str> = srv
        .bindings_by_doc
        .iter()
        .filter(|(_, slots)| slots.values().any(|b| b.blob_id == blob_id))
        .map(|(did, _)| did.as_str())
        .collect();
    if bound_doc_ids.is_empty() {
        return Err(json_response(
            404,
            &json!({ "code": "blob_not_found", "error": "Blob not found" }),
        ));
    }
    if !bound_doc_ids.iter().any(|did| {
        srv.documents
            .get(*did)
            .is_some_and(|doc| user_can_read_document(srv, doc, authed_user))
    }) {
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "Forbidden" }),
        ));
    }
    Ok(())
}

pub(crate) fn handle_blob_download_desc(
    srv: &SimServer,
    authed_user: &str,
    blob_id: &str,
) -> HttpResponse {
    if let Err(resp) = authorize_blob_read(srv, authed_user, blob_id) {
        return resp;
    }
    let Some(bytes) = srv.blobs.get(blob_id) else {
        return json_response(404, &json!({ "error": "blob not found" }));
    };
    let sha = hex_lower(&sha256_bytes(bytes));
    json_response(
        200,
        &json!({
            "blobId": blob_id,
            "byteLength": bytes.len(),
            "sha256": sha,
            "source": {
                "kind": "signed-url",
                "url": format!("{SIM_R2_ORIGIN}/blob/{blob_id}?sig=sim-dl"),
                "expiresAt": "2030-01-01T00:00:00.000Z",
            },
        }),
    )
}

pub(crate) fn handle_blob_bytes(
    srv: &mut SimServer,
    authed_user: &str,
    blob_id: &str,
) -> HttpResponse {
    if let Err(resp) = authorize_blob_read(srv, authed_user, blob_id) {
        return resp;
    }
    let Some(mut bytes) = srv.blobs.get(blob_id).cloned() else {
        return json_response(404, &json!({ "error": "blob not found" }));
    };
    maybe_tamper_blob_bytes(srv, &mut bytes);
    let sha = hex_lower(&sha256_bytes(&bytes));
    HttpResponse {
        status: 200,
        headers: vec![
            HttpHeader {
                name: "X-Tearleads-Api-Version".to_owned(),
                value: "7".to_owned(),
            },
            HttpHeader {
                name: "X-Tearleads-Blob-Sha256".to_owned(),
                value: sha,
            },
        ],
        body: bytes,
    }
}

fn canonical_hash(val: &Value, domain: KeyingHashDomain) -> String {
    let raw = serde_json::to_string(val).unwrap_or_else(|_| "{}".to_owned());
    parse_canonical_json(&raw)
        .map(|canon| hex_lower(&keying_domain_hash(domain, &canon)))
        .unwrap_or_default()
}
