//! Document sync (`POST /documents/{id}/sync`) and purge-proof HTTP handlers
//! for the simulated Tearleads API server.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::server_access::user_can_read_document;
use crate::server_http::{audit_org_access, json_response};
use crate::server_mutations_docs::{
    apply_synced_content_key_bundle, validate_sync_content_key_epoch,
};
use crate::server_types::{SimCommittedDocUpdate, SimServer};
use crate::server_verify::{
    authorize_doc_sync_access, consume_request_replica_lag, enforce_sync_min_lsn,
    is_min_lsn_lagging, min_lsn_unsatisfied_response, validate_opt_min_lsn,
    verify_outgoing_updates_auth_and_headers,
};

/// Most updates one pull page carries, like the real API's count limit. The
/// real API also ends a page at a byte limit, which the simulator has not.
const MAX_PULL_PAGE_UPDATES: usize = 64;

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
    }

    build_sync_pull_response(
        srv,
        doc_id,
        &body,
        &pushed.accepted,
        pushed.commit_lsn.as_deref(),
    )
}

#[derive(Default)]
pub(crate) struct PushedUpdates {
    /// Updates the response acknowledges, with those of an earlier attempt.
    pub(crate) accepted: Vec<String>,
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
        let pulled = build_sync_pull_response(srv, doc_id, &item, &[], None);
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
        if held.is_some_and(|document| document.update_ids.contains(uid)) {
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
        pushed.accepted.push(uid.to_owned());
        pushed.inserted.push(uid.to_owned());
        pushed.commit_lsn = Some(lsn);
    }
    pushed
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
    let Some(doc) = srv.documents.get(doc_id) else {
        return json_response(404, &json!({ "code": "document_not_found" }));
    };
    // A cursor resumes one pull, up to the update that was last when it began.
    let (start_idx, end_idx) = if let Some(cursor) = body.get("pullCursor").and_then(Value::as_str)
    {
        let Some(bounds) = read_pull_cursor(doc_id, cursor, doc.updates.len()) else {
            return json_response(
                409,
                &json!({ "code": "document_sync_state_stale", "error": "stale pull cursor" }),
            );
        };
        bounds
    } else {
        let processed = cursor_id
            .and_then(|cid| doc.updates.iter().position(|u| u.update_id == cid))
            .map_or(0, |pos| pos + 1);
        (processed, doc.updates.len())
    };
    let page_end = end_idx.min(start_idx.saturating_add(pull_page_limit(body)));
    let has_more = page_end < end_idx;
    let mut updates_out: Vec<Value> = doc
        .updates
        .get(start_idx..page_end)
        .unwrap_or_default()
        .iter()
        .map(|u| u.wire_json.clone())
        .collect();
    if srv.faults.forge_pulled_write_headers > 0
        && let Some(first) = updates_out.first_mut()
    {
        corrupt_write_header_signature(first);
        srv.faults.forge_pulled_write_headers -= 1;
        srv.audit.adversarial_attacks_injected =
            srv.audit.adversarial_attacks_injected.saturating_add(1);
    }
    let through_id = end_idx
        .checked_sub(1)
        .and_then(|last| doc.updates.get(last))
        .map(|u| u.update_id.clone());
    // A page that is not the last needs a position to resume from.
    let commit_lsn = commit_lsn.map(str::to_owned).or_else(|| {
        let last = doc.updates.last().filter(|_| has_more)?;
        Some(format!("0/{:X}", last.lsn))
    });

    let planned_epoch = body
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .unwrap_or(u64::from(doc.content_key_epoch));
    let historical_bundles: Vec<Value> = doc
        .historical_content_key_bundles
        .iter()
        .filter(|b| {
            b.get("contentKeyEpoch")
                .and_then(Value::as_u64)
                .is_some_and(|ep| ep >= 1 && ep < planned_epoch)
        })
        .cloned()
        .collect();

    json_response(
        200,
        &json!({
            "documentId": doc_id,
            "commitLsn": commit_lsn,
            "commitLsnMode": "tracked",
            "acceptedOutgoingUpdateIds": accepted,
            "contentKeyBundles": historical_bundles,
            "updates": updates_out,
            "pullPage": {
                "hasMore": has_more,
                "nextCursor": has_more.then(|| format!("{doc_id}:{page_end}/{end_idx}")),
                "throughUpdateCount": end_idx,
                "throughUpdateId": through_id,
            },
        }),
    )
}

/// Next and last position of a cursor this server handed out for the document,
/// if the document still holds them.
fn read_pull_cursor(doc_id: &str, cursor: &str, held: usize) -> Option<(usize, usize)> {
    let positions = cursor.strip_prefix(doc_id)?.strip_prefix(':')?;
    let (start, end) = positions.split_once('/')?;
    let bounds: (usize, usize) = (start.parse().ok()?, end.parse().ok()?);
    (bounds.0 < bounds.1 && bounds.1 <= held).then_some(bounds)
}

fn pull_page_limit(body: &Value) -> usize {
    body.get("maxPageUpdates")
        .and_then(Value::as_u64)
        .and_then(|limit| usize::try_from(limit).ok())
        .map_or(MAX_PULL_PAGE_UPDATES, |limit| {
            limit.clamp(1, MAX_PULL_PAGE_UPDATES)
        })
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
