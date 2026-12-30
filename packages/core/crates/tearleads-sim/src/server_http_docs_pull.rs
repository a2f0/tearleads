//! Pull-page selection, `localVersionVector` frontier filtering, and response
//! encoding for [`super::server_http_docs`].

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::crdt::satisfies_version_vector;

use crate::server_http::json_response;
use crate::server_types::{SimCommittedDocUpdate, SimServer};

/// Most updates one pull page carries, like the real API's count limit.
const MAX_PULL_PAGE_UPDATES: usize = 64;

/// Returns `true` when `update` carries operations not yet covered by `client_vv`
/// (matching `packages/api/src/documents/documentUpdateStore.ts` frontier filtering).
fn update_missing_from_frontier(update: &SimCommittedDocUpdate, client_vv: &str) -> bool {
    let start_vv = update
        .wire_json
        .get("partialStartVersionVector")
        .and_then(Value::as_str)
        .unwrap_or("");
    let end_vv = update
        .wire_json
        .get("partialEndVersionVector")
        .and_then(Value::as_str)
        .unwrap_or("");
    if start_vv == end_vv {
        return false;
    }
    !satisfies_version_vector(Some(client_vv), end_vv).unwrap_or(false)
}

/// Selects one page of updates in `doc_updates[start_idx..end_idx]`, filtering
/// by `client_vv` when present and returning `(updates, next_cursor_idx)`.
fn select_pull_page_updates(
    doc_updates: &[SimCommittedDocUpdate],
    start_idx: usize,
    end_idx: usize,
    limit: usize,
    client_vv: Option<&str>,
) -> (Vec<Value>, Option<usize>) {
    let mut selected = Vec::new();
    let mut idx = start_idx;
    while idx < end_idx && selected.len() < limit {
        if let Some(update) = doc_updates.get(idx) {
            let include = match client_vv {
                Some(vv) => update_missing_from_frontier(update, vv),
                None => true,
            };
            if include {
                selected.push(update.wire_json.clone());
            }
        }
        idx = idx.saturating_add(1);
    }
    // Advance past any trailing covered updates so `hasMore` is false when no
    // further missing updates remain before `end_idx`.
    while idx < end_idx {
        let Some(update) = doc_updates.get(idx) else {
            break;
        };
        let include = match client_vv {
            Some(vv) => update_missing_from_frontier(update, vv),
            None => true,
        };
        if include {
            return (selected, Some(idx));
        }
        idx = idx.saturating_add(1);
    }
    (selected, None)
}

pub(super) fn build_sync_pull_response(
    srv: &mut SimServer,
    doc_id: &str,
    body: &Value,
    accepted: &[String],
    accepted_created_at: &BTreeMap<String, String>,
    commit_lsn: Option<&str>,
) -> HttpResponse {
    let cursor_id = body
        .get("processedThroughUpdateId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let client_vv = body
        .get("localVersionVector")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let Some(doc) = srv.documents.get(doc_id) else {
        return json_response(404, &json!({ "code": "document_not_found" }));
    };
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
    let limit = pull_page_limit(srv, body);
    let (mut updates_out, next_cursor_idx) =
        select_pull_page_updates(&doc.updates, start_idx, end_idx, limit, client_vv);
    let has_more = next_cursor_idx.is_some();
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
    let commit_lsn = commit_lsn.map(str::to_owned).or_else(|| {
        let last = doc.updates.last().filter(|_| has_more)?;
        Some(format!("0/{:X}", last.lsn))
    });

    let planned_epoch = body
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .unwrap_or(u64::from(doc.content_key_epoch));
    let historical_bundles =
        match crate::server_http::cited_historical_bundles(doc, planned_epoch, &updates_out) {
            Ok(bundles) => bundles,
            Err(resp) => return resp,
        };

    let mut payload = json!({
        "documentId": doc_id,
        "commitLsn": commit_lsn,
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": accepted,
        "contentKeyBundles": historical_bundles,
        "updates": updates_out,
        "pullPage": {
            "hasMore": has_more,
            "nextCursor": next_cursor_idx.map(|page_end| format!("{doc_id}:{page_end}/{end_idx}")),
            "throughUpdateCount": end_idx,
            "throughUpdateId": through_id,
        },
    });
    if !accepted_created_at.is_empty()
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "acceptedOutgoingUpdateCreatedAt".to_owned(),
            json!(accepted_created_at),
        );
    }
    json_response(200, &payload)
}

/// Next and last position of a cursor this server handed out for the document,
/// if the document still holds them.
fn read_pull_cursor(doc_id: &str, cursor: &str, held: usize) -> Option<(usize, usize)> {
    let positions = cursor.strip_prefix(doc_id)?.strip_prefix(':')?;
    let (start, end) = positions.split_once('/')?;
    let bounds: (usize, usize) = (start.parse().ok()?, end.parse().ok()?);
    (bounds.0 < bounds.1 && bounds.1 <= held).then_some(bounds)
}

fn pull_page_limit(srv: &SimServer, body: &Value) -> usize {
    let base = body
        .get("maxPageUpdates")
        .and_then(Value::as_u64)
        .and_then(|limit| usize::try_from(limit).ok())
        .map_or(MAX_PULL_PAGE_UPDATES, |limit| {
            limit.clamp(1, MAX_PULL_PAGE_UPDATES)
        });
    srv.faults
        .force_pull_page_limit
        .map_or(base, |forced| base.min(forced.max(1)))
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
