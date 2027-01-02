//! HTTP route handlers (`/transparency/logs/{logId}/proofs/{inclusion,consistency}`)
//! and automatic Gate 3 `transparencyProof` response attachment + fault injection
//! for [`crate::SimServer`].

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::dates::format_epoch_ms_iso;
use tearleads_core::transparency::{
    LogProofBundle, TransparencyProofEnvelope, parse_known_checkpoints_json,
};
use tearleads_engine::transparency::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, classify_transparency_route,
};

use crate::server_http::json_response;
use crate::server_types::SimServer;
use crate::transparency::faults::{TransparencyFault, take_matching_fault};
use crate::transparency::harvest::harvest_server_state_and_route;
use crate::transparency::log::{BundleBuildParams, SimTransparencyLog, envelope_to_json};
use crate::transparency::select::collect_route_leaf_indices;

/// Dispatches an API request through `/transparency/logs/...` query routes or
/// `route_api_request`, then attaches a Gate 3 `transparencyProof` envelope when enabled.
pub(crate) fn dispatch_api_with_transparency(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
    path: &str,
    cluster_ms: u64,
) -> HttpResponse {
    if let Some(resp) = handle_transparency_query_route(srv, device_id, req, path) {
        return resp;
    }
    let now_iso = format_epoch_ms_iso(cluster_ms);
    let resp = crate::server_http::route_api_request(srv, device_id, req, path, &now_iso);
    maybe_attach_transparency_proof(
        srv,
        device_id,
        req,
        path,
        resp,
        cluster_ms / 1_000,
        &now_iso,
    )
}

/// Serves `/transparency/logs/{encodedLogId}/proofs/{inclusion,consistency}`
/// or returns `None` if `path` is not a transparency proof query route.
pub(crate) fn handle_transparency_query_route(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
    path: &str,
) -> Option<HttpResponse> {
    if req.method != HttpMethod::Get {
        return None;
    }
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    let rest = pathname.strip_prefix("/transparency/logs/")?;
    let (encoded_log_id, suffix) = rest.split_once("/proofs/")?;
    let decoded_log_id = percent_decode(encoded_log_id);
    let state = srv.transparency.as_mut()?;
    if state.log.log_id() != decoded_log_id {
        return Some(json_response(
            404,
            &json!({ "code": "not_found", "error": "unknown transparency logId" }),
        ));
    }

    match suffix {
        "inclusion" => Some(handle_inclusion_query(state, query)),
        "consistency" => Some(handle_consistency_query(state, device_id, path, query)),
        _ => Some(json_response(
            404,
            &json!({ "code": "not_found", "error": "unknown transparency proof endpoint" }),
        )),
    }
}

fn handle_inclusion_query(
    state: &mut crate::transparency::SimTransparencyState,
    query: &str,
) -> HttpResponse {
    let Some(tree_size) = query_param(query, "treeSize").and_then(|v| v.parse::<u64>().ok()) else {
        return json_response(400, &json!({ "error": "missing treeSize" }));
    };
    let Some(leaf_hash) = query_param(query, "leafHash") else {
        return json_response(400, &json!({ "error": "missing leafHash" }));
    };
    let Some(leaf_index) = state.log.lookup_leaf_hash(leaf_hash) else {
        return json_response(404, &json!({ "error": "leaf not found" }));
    };
    let Ok(entry) = state.log.inclusion_entry(tree_size, leaf_index, false) else {
        return json_response(
            404,
            &json!({ "error": "tree size exceeds signed frontier" }),
        );
    };
    state.audit.inclusion_queries_served = state.audit.inclusion_queries_served.saturating_add(1);
    json_response(
        200,
        &json!({
            "logId": state.log.log_id(),
            "treeSize": tree_size,
            "leafHash": entry.leaf_hash,
            "leafIndex": entry.leaf_index,
            "auditPath": entry.audit_path,
        }),
    )
}

fn handle_consistency_query(
    state: &mut crate::transparency::SimTransparencyState,
    device_id: &str,
    path: &str,
    query: &str,
) -> HttpResponse {
    let Some(first) = query_param(query, "first").and_then(|v| v.parse::<u64>().ok()) else {
        return json_response(400, &json!({ "error": "missing first" }));
    };
    let Some(second) = query_param(query, "second").and_then(|v| v.parse::<u64>().ok()) else {
        return json_response(400, &json!({ "error": "missing second" }));
    };
    if let Some(fault) = take_matching_fault(&mut state.faults, device_id, path, true) {
        match fault {
            TransparencyFault::FailConsistencyBridgeHttp(status) => {
                state.audit.faults_injected = state.audit.faults_injected.saturating_add(1);
                return json_response(status, &json!({ "error": "injected bridge fault" }));
            }
            TransparencyFault::TamperConsistencyBridgeResponse => {
                state.audit.faults_injected = state.audit.faults_injected.saturating_add(1);
                state.audit.consistency_queries_served =
                    state.audit.consistency_queries_served.saturating_add(1);
                let mut hashes = state
                    .log
                    .consistency_proof_hex(first, second)
                    .unwrap_or_default();
                corrupt_hash_list(&mut hashes);
                return json_response(200, &json!({ "nodeHashes": hashes }));
            }
            _ => {}
        }
    }
    let Ok(node_hashes) = state.log.consistency_proof_hex(first, second) else {
        return json_response(404, &json!({ "error": "invalid consistency range" }));
    };
    state.audit.consistency_queries_served =
        state.audit.consistency_queries_served.saturating_add(1);
    json_response(200, &json!({ "nodeHashes": node_hashes }))
}

/// Attaches a real witnessed Gate 3 `transparencyProof` envelope (or executes a
/// matched adversarial fault) on 2xx responses to transparency-wired API routes.
pub(crate) fn maybe_attach_transparency_proof(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
    path: &str,
    mut resp: HttpResponse,
    now_unix_seconds: u64,
    now_iso: &str,
) -> HttpResponse {
    if srv.transparency.is_none() || !(200..300).contains(&resp.status) {
        return resp;
    }
    let Some(route) = classify_transparency_route(req.method, path) else {
        return resp;
    };
    let Ok(mut resp_json) = serde_json::from_slice::<Value>(&resp.body) else {
        return resp;
    };
    if !resp_json.is_object() {
        return resp;
    }
    let req_json = (!req.body.is_empty())
        .then(|| serde_json::from_slice::<Value>(&req.body).ok())
        .flatten();

    harvest_server_state_and_route(srv, route, req_json.as_ref(), &resp_json);

    let Some(state) = srv.transparency.as_mut() else {
        return resp;
    };
    let log_id = state.log.log_id().to_owned();
    let (client_seen, client_witnessed) = read_known_checkpoints(req, &log_id, &mut state.audit);
    let leaf_indices = collect_route_leaf_indices(&state.log, route, req_json.as_ref(), &resp_json);
    let matched_fault = take_matching_fault(&mut state.faults, device_id, path, false);

    if leaf_indices.is_empty() && matched_fault.is_none() {
        return resp;
    }
    if state.log.tree_size() == 0 {
        return resp;
    }
    if matches!(matched_fault, Some(TransparencyFault::OmitProof)) {
        state.audit.faults_injected = state.audit.faults_injected.saturating_add(1);
        return resp;
    }

    let (bundle, fault_applied) = match build_bundle_with_fault(
        &state.log,
        &FaultedBundleInput {
            client_seen,
            client_witnessed,
            now_unix_seconds,
            now_iso,
            leaf_indices: &leaf_indices,
            fault: matched_fault.as_ref(),
        },
    ) {
        Ok(res) => res,
        Err(err) => {
            state.audit.internal_proof_errors = state.audit.internal_proof_errors.saturating_add(1);
            return json_response(
                500,
                &json!({ "code": "sim_transparency_proof_error", "error": err.to_string() }),
            );
        }
    };
    let served_size = bundle.current_checkpoint.unsigned.tree_size;
    let envelope = TransparencyProofEnvelope { logs: vec![bundle] };
    let proof_json = match envelope_to_json(&envelope) {
        Ok(v) => v,
        Err(err) => {
            state.audit.internal_proof_errors = state.audit.internal_proof_errors.saturating_add(1);
            return json_response(
                500,
                &json!({ "code": "sim_transparency_proof_error", "error": err.to_string() }),
            );
        }
    };
    if let Some(obj) = resp_json.as_object_mut() {
        obj.insert("transparencyProof".to_owned(), proof_json);
    }
    match serde_json::to_vec(&resp_json) {
        Ok(encoded) => {
            resp.body = encoded;
            if fault_applied {
                state.audit.faults_injected = state.audit.faults_injected.saturating_add(1);
            }
            state.audit.envelopes_attached = state.audit.envelopes_attached.saturating_add(1);
            let entry = state
                .audit
                .max_served_tree_size_by_device
                .entry(device_id.to_owned())
                .or_insert(0);
            *entry = (*entry).max(served_size);
            resp
        }
        Err(err) => {
            state.audit.internal_proof_errors = state.audit.internal_proof_errors.saturating_add(1);
            json_response(
                500,
                &json!({ "code": "sim_transparency_proof_error", "error": err.to_string() }),
            )
        }
    }
}

struct FaultedBundleInput<'a> {
    client_seen: u64,
    client_witnessed: u64,
    now_unix_seconds: u64,
    now_iso: &'a str,
    leaf_indices: &'a [usize],
    fault: Option<&'a TransparencyFault>,
}

fn honest_bundle(
    log: &SimTransparencyLog,
    input: &FaultedBundleInput<'_>,
    seen_size: u64,
    witnessed_size: u64,
    witness_ts: u64,
) -> Result<LogProofBundle, crate::error::SimError> {
    log.build_bundle(&BundleBuildParams {
        seen_size,
        witnessed_size,
        client_seen: input.client_seen,
        client_witnessed: input.client_witnessed,
        now_iso: input.now_iso,
        witness_ts,
        leaf_indices: input.leaf_indices,
    })
}

fn build_bundle_with_fault(
    log: &SimTransparencyLog,
    input: &FaultedBundleInput<'_>,
) -> Result<(LogProofBundle, bool), crate::error::SimError> {
    let tip = log.tree_size();
    match input.fault {
        None
        | Some(
            TransparencyFault::OmitProof
            | TransparencyFault::TamperConsistencyBridgeResponse
            | TransparencyFault::FailConsistencyBridgeHttp(_),
        ) => Ok((
            honest_bundle(log, input, tip, tip, input.now_unix_seconds)?,
            false,
        )),
        Some(TransparencyFault::RollbackToTreeSize(target)) => {
            let sz = (*target).clamp(1, tip);
            Ok((
                log.build_bundle(&BundleBuildParams {
                    seen_size: sz,
                    witnessed_size: sz,
                    client_seen: 0,
                    client_witnessed: 0,
                    now_iso: input.now_iso,
                    witness_ts: input.now_unix_seconds,
                    leaf_indices: input.leaf_indices,
                })?,
                true,
            ))
        }
        Some(TransparencyFault::SplitViewEquivocation {
            at_tree_size,
            branch_tag,
            cosign_witness,
        }) => {
            let sz = at_tree_size.unwrap_or(tip).clamp(1, tip);
            let mut bundle = honest_bundle(log, input, sz, sz, input.now_unix_seconds)?;
            let forged_root = SimTransparencyLog::forged_split_root(sz, branch_tag);
            bundle.current_checkpoint =
                log.sign_checkpoint(sz, input.now_iso, None, Some(forged_root.clone()), None)?;
            if *cosign_witness {
                bundle.witnessed_checkpoint = log.sign_checkpoint(
                    sz,
                    input.now_iso,
                    Some(input.now_unix_seconds),
                    Some(forged_root),
                    None,
                )?;
            }
            Ok((bundle, true))
        }
        Some(TransparencyFault::TamperInclusionProof) => {
            let mut bundle = honest_bundle(log, input, tip, tip, input.now_unix_seconds)?;
            if let Some(first) = bundle.inclusions.first_mut() {
                corrupt_hash_list(&mut first.audit_path);
                Ok((bundle, true))
            } else {
                Ok((bundle, false))
            }
        }
        Some(TransparencyFault::TamperConsistencyProof) => {
            let mut bundle = honest_bundle(log, input, tip, tip, input.now_unix_seconds)?;
            corrupt_hash_list(&mut bundle.client_consistency_proof);
            Ok((bundle, true))
        }
        Some(TransparencyFault::WrongLogId(bad_log_id)) => {
            let mut bundle = honest_bundle(log, input, tip, tip, input.now_unix_seconds)?;
            bundle.log_id.clone_from(bad_log_id);
            bundle.current_checkpoint =
                log.sign_checkpoint(tip, input.now_iso, None, None, Some(bad_log_id))?;
            bundle.witnessed_checkpoint = log.sign_checkpoint(
                tip,
                input.now_iso,
                Some(input.now_unix_seconds),
                None,
                Some(bad_log_id),
            )?;
            Ok((bundle, true))
        }
        Some(TransparencyFault::FreezeWitness {
            timestamp_unix_seconds,
            frozen_witnessed_tree_size,
        }) => {
            let wit_sz = frozen_witnessed_tree_size.unwrap_or(tip).clamp(1, tip);
            Ok((
                honest_bundle(log, input, tip, wit_sz, *timestamp_unix_seconds)?,
                true,
            ))
        }
        Some(TransparencyFault::LagWitnessAtTreeSize {
            witnessed_tree_size,
        }) => {
            let wit_sz = (*witnessed_tree_size).clamp(1, tip);
            Ok((
                honest_bundle(log, input, tip, wit_sz, input.now_unix_seconds)?,
                true,
            ))
        }
    }
}

fn read_known_checkpoints(
    req: &HttpRequest,
    log_id: &str,
    audit: &mut crate::transparency::SimTransparencyAudit,
) -> (u64, u64) {
    let Some(header_val) = req
        .headers
        .iter()
        .find(|h| {
            h.name
                .eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
        })
        .map(|h| h.value.as_str())
    else {
        return (0, 0);
    };
    let Ok(entries) = parse_known_checkpoints_json(header_val) else {
        return (0, 0);
    };
    audit.seen_known_checkpoints_headers = audit.seen_known_checkpoints_headers.saturating_add(1);
    entries
        .into_iter()
        .find(|e| e.log_id == log_id)
        .map_or((0, 0), |e| (e.seen_tree_size, e.witnessed_tree_size))
}

fn corrupt_hash_list(hashes: &mut Vec<String>) {
    if let Some(first) = hashes.first_mut() {
        let replacement = if first.starts_with('a') { 'b' } else { 'a' };
        let mut chars: Vec<char> = first.chars().collect();
        if let Some(c) = chars.first_mut() {
            *c = replacement;
        }
        *first = chars.into_iter().collect();
    } else {
        hashes.push("f".repeat(64));
    }
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix(&format!("{key}=")))
        .filter(|val| !val.is_empty())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'%'
            && let (Some(&b1), Some(&b2)) = (bytes.get(i + 1), bytes.get(i + 2))
            && let (Some(hi), Some(lo)) = (hex_val(b1), hex_val(b2))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(b);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_owned())
}

const fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
