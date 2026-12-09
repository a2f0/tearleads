//! Document sync (`POST /documents/{id}/sync`) and purge-proof HTTP handlers
//! for the simulated Tearleads API server.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::server_http::{audit_org_access, json_response};
use crate::server_types::{SimCommittedDocUpdate, SimServer};

pub(crate) fn handle_document_sync(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
    path: &str,
    now_iso: &str,
) -> HttpResponse {
    let doc_id = path
        .strip_prefix("/documents/")
        .and_then(|s| s.strip_suffix("/sync"))
        .unwrap_or("");
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let outgoing = body
        .get("outgoingUpdates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let Some((doc_org, doc_epoch)) = srv
        .documents
        .get(doc_id)
        .map(|d| (d.organization_id.clone(), d.content_key_epoch))
    else {
        return json_response(
            404,
            &json!({ "code": "document_not_found", "error": "missing doc" }),
        );
    };
    audit_org_access(srv, device_id, &doc_org);

    if let Some(conflict_resp) = maybe_inject_sync_conflict(srv, device_id, !outgoing.is_empty()) {
        return conflict_resp;
    }
    let content_key_epoch = body
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .unwrap_or(u64::from(doc_epoch));
    let (accepted, commit_lsn) = match apply_outgoing_updates(
        srv,
        doc_id,
        device_id,
        authed_user,
        content_key_epoch,
        &outgoing,
        now_iso,
    ) {
        Ok(res) => res,
        Err(resp) => return resp,
    };

    if !accepted.is_empty() {
        let hint = json!({
            "type": "document_update_created",
            "documentId": doc_id,
        })
        .to_string();
        srv.broadcast_ws_hint(&hint, Some(device_id));
    }

    build_sync_pull_response(srv, doc_id, &body, &accepted, commit_lsn.as_deref())
}

fn maybe_inject_sync_conflict(
    srv: &mut SimServer,
    device_id: &str,
    has_outgoing: bool,
) -> Option<HttpResponse> {
    if !has_outgoing {
        return None;
    }
    if let Some(c) = srv.faults.inject_update_id_conflict.get_mut(device_id)
        && *c > 0
    {
        *c -= 1;
        return Some(json_response(
            409,
            &json!({ "code": "document_sync_update_id_conflict", "error": "injected rekey" }),
        ));
    }
    if let Some(c) = srv.faults.inject_peer_owned_conflict.get_mut(device_id)
        && *c > 0
    {
        *c -= 1;
        return Some(json_response(
            409,
            &json!({
                "code": "document_sync_peer_owned",
                "error": "injected peer ownership conflict",
                "peerFrontiers": [{ "peerId": "101", "committedEndCounter": 0 }],
            }),
        ));
    }
    None
}

fn apply_outgoing_updates(
    srv: &mut SimServer,
    doc_id: &str,
    device_id: &str,
    authed_user: &str,
    content_key_epoch: u64,
    outgoing: &[Value],
    now_iso: &str,
) -> Result<(Vec<String>, Option<String>), HttpResponse> {
    let mut accepted = Vec::new();
    let mut commit_lsn: Option<String> = None;
    for upd in outgoing {
        let uid = upd.get("id").and_then(Value::as_str).unwrap_or("");
        if uid.is_empty() {
            continue;
        }
        let already = srv
            .documents
            .get(doc_id)
            .is_some_and(|d| d.update_ids.contains(uid));
        if already {
            return Err(json_response(
                409,
                &json!({ "code": "document_sync_update_id_conflict", "error": "duplicate id" }),
            ));
        }
        let seq = srv.alloc_seq();
        let lsn = format!("0/{seq:X}");
        let mut stored_wire = upd.clone();
        if let Some(obj) = stored_wire.as_object_mut() {
            obj.insert("documentId".to_owned(), Value::String(doc_id.to_owned()));
            obj.insert("accessEpoch".to_owned(), Value::from(content_key_epoch));
            obj.insert("createdAt".to_owned(), Value::String(now_iso.to_owned()));
            let fp = obj
                .get("writeHeader")
                .and_then(|wh| wh.get("writerKeyFingerprint"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            obj.insert("authorFingerprint".to_owned(), Value::String(fp));
        }
        if let Some(doc) = srv.documents.get_mut(doc_id) {
            doc.update_ids.insert(uid.to_owned());
            doc.updates.push(SimCommittedDocUpdate {
                lsn: seq,
                update_id: uid.to_owned(),
                wire_json: stored_wire,
                writer_user_id: authed_user.to_owned(),
                writer_device_id: device_id.to_owned(),
            });
            now_iso.clone_into(&mut doc.updated_at);
        }
        accepted.push(uid.to_owned());
        commit_lsn = Some(lsn);
    }
    Ok((accepted, commit_lsn))
}

fn build_sync_pull_response(
    srv: &mut SimServer,
    doc_id: &str,
    body: &Value,
    accepted: &[String],
    commit_lsn: Option<&str>,
) -> HttpResponse {
    let cursor_id = body
        .get("processedThroughUpdateId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let forge = srv.faults.forge_pulled_write_headers > 0;
    if forge {
        srv.faults.forge_pulled_write_headers -= 1;
        srv.audit.adversarial_attacks_injected =
            srv.audit.adversarial_attacks_injected.saturating_add(1);
    }

    let Some(doc) = srv.documents.get(doc_id) else {
        return json_response(404, &json!({ "code": "document_not_found" }));
    };
    let start_idx = cursor_id
        .and_then(|cid| doc.updates.iter().position(|u| u.update_id == cid))
        .map_or(0, |pos| pos + 1);
    let mut updates_out: Vec<Value> = doc
        .updates
        .get(start_idx..)
        .unwrap_or_default()
        .iter()
        .map(|u| u.wire_json.clone())
        .collect();
    if forge && let Some(first) = updates_out.first_mut() {
        corrupt_write_header_signature(first);
    }
    let through_count = doc.updates.len();
    let through_id = doc.updates.last().map(|u| u.update_id.clone());

    json_response(
        200,
        &json!({
            "documentId": doc_id,
            "commitLsn": commit_lsn,
            "commitLsnMode": "tracked",
            "acceptedOutgoingUpdateIds": accepted,
            "contentKeyBundles": [],
            "updates": updates_out,
            "pullPage": {
                "hasMore": false,
                "nextCursor": Value::Null,
                "throughUpdateCount": through_count,
                "throughUpdateId": through_id,
            },
        }),
    )
}

fn corrupt_write_header_signature(update_wire: &mut Value) {
    if let Some(sig) = update_wire
        .get("writeHeader")
        .and_then(|wh| wh.get("signature"))
        .and_then(Value::as_str)
        && let Some(mut raw) = decode_canonical_base64(sig)
        && let Some(first) = raw.first_mut()
    {
        *first ^= 0xff;
        if let Some(wh) = update_wire
            .get_mut("writeHeader")
            .and_then(Value::as_object_mut)
        {
            wh.insert(
                "signature".to_owned(),
                Value::String(encode_canonical_base64(&raw)),
            );
        }
    }
}

pub(crate) fn handle_purge_proof(srv: &SimServer, path: &str) -> HttpResponse {
    let doc_id = path
        .strip_prefix("/documents/")
        .and_then(|s| s.strip_suffix("/purge"))
        .unwrap_or("");
    if let Some(proof) = srv
        .documents
        .get(doc_id)
        .and_then(|d| d.purge_proof.as_ref())
    {
        json_response(200, proof)
    } else {
        json_response(
            404,
            &json!({ "code": "purge_proof_not_found", "error": "not purged" }),
        )
    }
}
