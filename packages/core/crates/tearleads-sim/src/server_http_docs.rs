//! Document sync (`POST /documents/{id}/sync`) and purge-proof HTTP handlers
//! for the simulated Tearleads API server.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};

use crate::server_access::{authorize_doc_sync_access, user_can_read_document};
use crate::server_http::{audit_org_access, json_response};
use crate::server_http_docs_pull::build_sync_pull_response;
use crate::server_mutations_docs::{
    apply_synced_content_key_bundle, validate_sync_content_key_epoch,
};
use crate::server_types::{SimCommittedDocUpdate, SimServer};
use crate::server_verify::{
    consume_request_replica_lag, enforce_sync_min_lsn, is_min_lsn_lagging,
    min_lsn_unsatisfied_response, validate_opt_min_lsn, verify_outgoing_updates_auth_and_headers,
};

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
    // Match `documentSyncSchema.ts`: validate `minLsn` syntax before running the workflow.
    let required_min_lsn = match validate_opt_min_lsn(&body) {
        Ok(lsn) => lsn,
        Err(resp) => return resp,
    };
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
    let req_bundle = body.get("contentKeyBundle").filter(|v| v.is_object());
    if let Err(resp) = authorize_doc_sync_access(
        srv,
        doc_id,
        authed_user,
        !outgoing.is_empty() || req_bundle.is_some(),
    ) {
        return resp;
    }

    if let Some(conflict_resp) = maybe_inject_sync_conflict(srv, device_id, !outgoing.is_empty()) {
        return conflict_resp;
    }
    let content_key_epoch = body
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .unwrap_or(u64::from(doc_epoch));
    // Match `syncDocument.ts`: write authorization, WriteHeader verification,
    // and duplicate/conflict checks run before the `minLsn` precondition so
    // 400/403/409 refusals take precedence over a retryable 503.
    if let Err(resp) = verify_outgoing_updates_auth_and_headers(
        srv,
        doc_id,
        authed_user,
        content_key_epoch,
        &outgoing,
    ) {
        return resp;
    }
    if let Some(refusal) = refuse_outgoing_updates(srv, doc_id, &outgoing) {
        return refusal;
    }
    if let Err(resp) = validate_sync_content_key_epoch(
        srv,
        doc_id,
        content_key_epoch,
        req_bundle,
        !outgoing.is_empty(),
    ) {
        return resp;
    }
    if let Err(resp) = enforce_sync_min_lsn(srv, device_id, required_min_lsn) {
        return resp;
    }
    if let Some(new_bundle) = req_bundle {
        apply_synced_content_key_bundle(srv, doc_id, new_bundle);
    }
    let pushed = apply_outgoing_updates(
        srv,
        doc_id,
        device_id,
        authed_user,
        content_key_epoch,
        &outgoing,
        now_iso,
    );

    if !pushed.inserted.is_empty() {
        srv.touch_document(doc_id, now_iso);
        srv.hint_document_update(doc_id, &pushed.inserted, device_id);
        if let Some(dropped) = maybe_drop_committed_doc_sync_response(srv, device_id) {
            return dropped;
        }
    }

    build_sync_pull_response(
        srv,
        doc_id,
        &body,
        &pushed.accepted,
        &pushed.accepted_created_at,
        pushed.commit_lsn.as_deref(),
    )
}

#[derive(Default)]
pub(crate) struct PushedUpdates {
    /// Updates the response acknowledges, with those of an earlier attempt.
    pub(crate) accepted: Vec<String>,
    /// Server-recorded `createdAt` timestamps keyed by accepted update ID.
    pub(crate) accepted_created_at: BTreeMap<String, String>,
    /// Updates this request added, which are the ones peers are hinted about.
    pub(crate) inserted: Vec<String>,
    pub(crate) commit_lsn: Option<String>,
}

/// Answers `POST /documents/pulls/query`: one read-only sync per document.
pub(crate) fn handle_document_pulls(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // Match `documentPullQuery.ts`: reject any malformed/empty `minLsn` at schema parse time.
    let mut parsed_lsns = Vec::with_capacity(items.len());
    for item in &items {
        match validate_opt_min_lsn(item) {
            Ok(lsn) => parsed_lsns.push(lsn),
            Err(resp) => return resp,
        }
    }
    let has_doc_min_lsn = items.iter().zip(&parsed_lsns).any(|(item, lsn)| {
        let doc_id = item.get("documentId").and_then(Value::as_str).unwrap_or("");
        lsn.is_some() && srv.documents.contains_key(doc_id)
    });
    let transient_lag = has_doc_min_lsn && consume_request_replica_lag(srv, device_id);
    let mut lagging_by_lsn: BTreeMap<u64, bool> = BTreeMap::new();
    let mut results = Vec::new();
    let mut deferred_count = 0_usize;
    let mut non_deferred_count = 0_usize;
    for (item, required_lsn) in items.into_iter().zip(parsed_lsns) {
        let doc_id = item.get("documentId").and_then(Value::as_str).unwrap_or("");
        if let Some(org) = srv.documents.get(doc_id).map(|d| d.organization_id.clone()) {
            audit_org_access(srv, device_id, &org);
        }
        if srv
            .documents
            .get(doc_id)
            .is_some_and(|d| !user_can_read_document(srv, d, authed_user))
        {
            non_deferred_count += 1;
            results.push(json!({
                "documentId": doc_id,
                "failure": {
                    "status": 403,
                    "body": { "code": "forbidden", "error": "Forbidden" },
                },
            }));
            continue;
        }
        if let Some(lsn) = required_lsn
            && srv.documents.contains_key(doc_id)
        {
            let is_lagging = *lagging_by_lsn
                .entry(lsn)
                .or_insert_with(|| is_min_lsn_lagging(srv, lsn, transient_lag));
            if is_lagging {
                srv.audit.min_lsn_rejections = srv.audit.min_lsn_rejections.saturating_add(1);
                deferred_count += 1;
                results.push(json!({ "documentId": doc_id, "deferred": true }));
                continue;
            }
        }
        non_deferred_count += 1;
        let empty_created_at = BTreeMap::new();
        let pulled = build_sync_pull_response(srv, doc_id, &item, &[], &empty_created_at, None);
        let answer: Value = serde_json::from_slice(&pulled.body).unwrap_or(Value::Null);
        results.push(if pulled.status == 200 {
            json!({ "documentId": doc_id, "sync": answer })
        } else {
            json!({
                "documentId": doc_id,
                "failure": { "status": pulled.status, "body": answer },
            })
        });
    }
    if deferred_count > 0 && non_deferred_count == 0 {
        return min_lsn_unsatisfied_response();
    }
    json_response(200, &json!({ "results": results }))
}

fn maybe_drop_committed_doc_sync_response(
    srv: &mut SimServer,
    device_id: &str,
) -> Option<HttpResponse> {
    let rem = srv
        .faults
        .drop_doc_sync_response_after_commit
        .get_mut(device_id)?;
    if *rem == 0 {
        return None;
    }
    *rem -= 1;
    Some(json_response(
        503,
        &json!({
            "code": "service_unavailable",
            "error": "injected lost ack after commit",
        }),
    ))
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

fn update_id(update: &Value) -> &str {
    update.get("id").and_then(Value::as_str).unwrap_or("")
}

/// Code and message of the API's two refusals of a held update ID.
const UPDATE_ID_CONFLICT: (&str, &str) = (
    "document_sync_update_id_conflict",
    "Document update id conflict",
);
const WRITE_HEADER_CONFLICT: (&str, &str) =
    ("document_sync_conflict", "Document write header conflict");

/// What the API compares of an update it holds, before the write header.
const UPDATE_CONTENT: [&str; 5] = [
    "encryptedData",
    "dependencyVersionVector",
    "partialStartVersionVector",
    "partialEndVersionVector",
    "plaintextHash",
];

/// Refuses a whole batch, as the API's transaction does, if it names one update
/// twice or reuses the ID of another. A retry passes only with the very bytes
/// that were accepted, so not one that was encrypted or signed again.
fn refuse_outgoing_updates(
    srv: &SimServer,
    doc_id: &str,
    outgoing: &[Value],
) -> Option<HttpResponse> {
    let ids: BTreeSet<_> = outgoing.iter().map(update_id).collect();
    if ids.len() != outgoing.len() {
        return Some(json_response(
            400,
            &json!({ "code": "invalid_request", "error": "duplicate outgoing update" }),
        ));
    }
    let held_elsewhere = srv
        .documents
        .values()
        .filter(|document| document.id != doc_id)
        .any(|document| ids.iter().any(|id| document.update_ids.contains(*id)));
    let held = &srv.documents.get(doc_id)?.updates;
    let refusal = if held_elsewhere {
        Some(UPDATE_ID_CONFLICT)
    } else {
        outgoing.iter().find_map(|update| {
            let held = held
                .iter()
                .find(|held| held.update_id == update_id(update))?;
            let same = |field: &str| update.get(field) == held.wire_json.get(field);
            if !UPDATE_CONTENT.into_iter().all(same) {
                Some(UPDATE_ID_CONFLICT)
            } else if !same("writeHeader") {
                Some(WRITE_HEADER_CONFLICT)
            } else {
                None
            }
        })
    };
    refusal.map(|(code, error)| json_response(409, &json!({ "code": code, "error": error })))
}

pub(crate) fn apply_outgoing_updates(
    srv: &mut SimServer,
    doc_id: &str,
    device_id: &str,
    authed_user: &str,
    content_key_epoch: u64,
    outgoing: &[Value],
    now_iso: &str,
) -> PushedUpdates {
    let mut pushed = PushedUpdates::default();
    for upd in outgoing {
        let uid = update_id(upd);
        if uid.is_empty() {
            continue;
        }
        let held = srv.documents.get(doc_id);
        if let Some(existing) =
            held.and_then(|document| document.updates.iter().find(|entry| entry.update_id == uid))
        {
            if let Some(ts) = existing.wire_json.get("createdAt").and_then(Value::as_str) {
                pushed
                    .accepted_created_at
                    .insert(uid.to_owned(), ts.to_owned());
            }
            pushed.accepted.push(uid.to_owned());
            continue;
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
        }
        pushed
            .accepted_created_at
            .insert(uid.to_owned(), now_iso.to_owned());
        pushed.accepted.push(uid.to_owned());
        pushed.inserted.push(uid.to_owned());
        pushed.commit_lsn = Some(lsn);
    }
    pushed
}
