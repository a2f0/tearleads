//! Stateful simulated Tearleads HTTP API implementing [`HttpPort`] for auth,
//! container/document discovery, document sync, blob/attachment sync, and purge proofs.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};

use crate::request_log::logged_path;
use crate::rng::SimClock;
use crate::server_access::user_can_read_document;
use crate::server_account::handle_account_route;
use crate::server_discovery::{document_lane, handle_lanes, parent_lane};
use crate::server_http_blobs::{handle_blob_route, handle_r2_signed_request};
use crate::server_http_docs::{handle_document_pulls, handle_document_sync};
use crate::server_mutations::handle_mutation_route;
use crate::server_projections::handle_projection_route;
use crate::server_refusals::{refusal, refuse_malformed};
use crate::server_register::handle_register;
use crate::server_types::SimServer;
use crate::server_verify::verify_auth_challenge_signature;
use crate::transparency::wire::dispatch_api_with_transparency;

/// Canonical simulated API origin.
pub const SIM_API_ORIGIN: &str = "https://sim-api.tearleads.test";
/// Canonical simulated object-store origin (must NEVER receive Bearer tokens!).
pub const SIM_R2_ORIGIN: &str = "https://sim-r2.test";

/// Simulated [`HttpPort`] bound to one device ID and shared [`SimServer`].
#[derive(Debug)]
pub struct SimHttpPort {
    device_id: String,
    server: Arc<Mutex<SimServer>>,
    clock: SimClock,
}

impl SimHttpPort {
    /// Creates a new simulated HTTP port for `device_id`.
    #[must_use]
    pub fn new(device_id: String, server: Arc<Mutex<SimServer>>, clock: SimClock) -> Self {
        Self {
            device_id,
            server,
            clock,
        }
    }
}

pub(crate) fn json_response(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![
            HttpHeader {
                name: "Content-Type".to_owned(),
                value: "application/json".to_owned(),
            },
            HttpHeader {
                name: "X-Tearleads-Api-Version".to_owned(),
                value: "7".to_owned(),
            },
        ],
        body: serde_json::to_vec(body).unwrap_or_default(),
    }
}

pub(crate) fn has_header(headers: &[HttpHeader], name: &str) -> bool {
    headers.iter().any(|h| h.name.eq_ignore_ascii_case(name))
}

pub(crate) fn bearer_token(headers: &[HttpHeader]) -> Option<&str> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("authorization"))
        .and_then(|h| h.value.strip_prefix("Bearer "))
}

pub(crate) fn audit_org_access(srv: &mut SimServer, device_id: &str, org_id: &str) {
    let unreadable = srv
        .audit
        .device_pauses_unreadable
        .get(device_id)
        .copied()
        .unwrap_or(false);
    let paused = srv
        .audit
        .device_paused_orgs
        .get(device_id)
        .is_some_and(|set| set.contains(org_id));
    if unreadable || paused {
        srv.audit.paused_org_http_violations =
            srv.audit.paused_org_http_violations.saturating_add(1);
    }
}

impl HttpPort for SimHttpPort {
    fn send(&mut self, req: &HttpRequest) -> Result<HttpResponse, PortError> {
        let mut srv = self
            .server
            .lock()
            .map_err(|_| PortError::Io("sim server lock poisoned".to_owned()))?;
        let result = self.answer(&mut srv, req);
        let path = logged_path(SIM_API_ORIGIN, &req.url);
        srv.requests.record(&self.device_id, req, &path, &result);
        result
    }
}

impl SimHttpPort {
    fn answer(&self, srv: &mut SimServer, req: &HttpRequest) -> Result<HttpResponse, PortError> {
        if srv.faults.partitioned_devices.contains(&self.device_id) {
            return Err(PortError::Network("simulated network partition".to_owned()));
        }
        srv.audit.total_http_requests = srv.audit.total_http_requests.saturating_add(1);

        if req.url.starts_with(SIM_R2_ORIGIN) {
            return Ok(handle_r2_signed_request(srv, req));
        }
        let Some(path) = req.url.strip_prefix(SIM_API_ORIGIN) else {
            return Err(PortError::Io(format!("unexpected origin: {}", req.url)));
        };

        if let Some(rem) = srv.faults.transient_500_remaining.get_mut(&self.device_id)
            && *rem > 0
            && !path.starts_with("/auth/")
        {
            *rem -= 1;
            let body = json!({ "error": "injected 500" });
            return Ok(json_response(500, &body));
        }

        let ms = self.clock.cluster_ms();
        Ok(dispatch_api_with_transparency(
            srv,
            &self.device_id,
            req,
            path,
            ms,
        ))
    }
}

fn resolve_authenticated_user(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
) -> Result<String, HttpResponse> {
    let Some(tok) = bearer_token(&req.headers) else {
        return Err(refusal(401, "Unauthorized"));
    };
    if let Some(rem) = srv.faults.expire_next_session_requests.get_mut(device_id)
        && *rem > 0
        && srv.sessions.contains_key(tok)
    {
        *rem -= 1;
        srv.expire_session(tok);
    }
    if srv.expired_sessions.contains(tok) {
        srv.audit.session_refresh_rejections =
            srv.audit.session_refresh_rejections.saturating_add(1);
        let body = json!({ "code": "session_refresh_required", "error": "Session expired" });
        return Err(json_response(401, &body));
    }
    // An app cannot tell a session that was taken from it from one that ran out.
    srv.sessions.get(tok).cloned().ok_or_else(|| {
        let body = json!({ "code": "session_refresh_required", "error": "Session expired" });
        json_response(401, &body)
    })
}

pub(crate) fn route_api_request(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
    path: &str,
    now_iso: &str,
) -> HttpResponse {
    if req.method == HttpMethod::Post && path == "/auth/register" {
        let body = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        return handle_register(srv, device_id, &body, now_iso);
    }
    if req.method == HttpMethod::Post && path.starts_with("/auth/") {
        if let Err(refused) = refuse_malformed(req.method, path, &req.body) {
            return refused;
        }
        return handle_auth(srv, device_id, req, path);
    }
    let authed_user = match resolve_authenticated_user(srv, device_id, req) {
        Ok(uid) => uid,
        Err(resp) => return resp,
    };
    if let Err(refused) = refuse_malformed(req.method, path, &req.body) {
        return refused;
    }

    if let Some(response) = handle_account_route(srv, device_id, &authed_user, req, path, now_iso) {
        return response;
    }
    if let Some(response) = handle_projection_route(srv, &authed_user, req, path) {
        return response;
    }
    if req.method == HttpMethod::Post && path == "/documents/pulls/query" {
        return handle_document_pulls(srv, device_id, &authed_user, req);
    }
    if req.method == HttpMethod::Post && path == "/containers/parent-lanes/query" {
        return handle_lanes(srv, device_id, &authed_user, req, parent_lane);
    }
    if req.method == HttpMethod::Post && path == "/containers/documents/query" {
        return handle_lanes(srv, device_id, &authed_user, req, document_lane);
    }
    if req.method == HttpMethod::Post && path.starts_with("/documents/") && path.ends_with("/sync")
    {
        return handle_document_sync(srv, device_id, &authed_user, req, path, now_iso);
    }
    if let Some(response) = handle_mutation_route(srv, device_id, &authed_user, req, path, now_iso)
    {
        return response;
    }
    let (path_no_query, query) = path.split_once('?').unwrap_or((path, ""));
    if req.method == HttpMethod::Get && path_no_query.starts_with("/documents/") {
        if path_no_query.ends_with("/purge") {
            return handle_purge_proof(srv, path_no_query);
        }
        if path_no_query.ends_with("/dek-log") {
            return handle_document_dek_log(srv, device_id, &authed_user, path_no_query, query);
        }
    }
    if path_no_query.starts_with("/blobs/") || path_no_query.ends_with("/attachments") {
        return handle_blob_route(srv, device_id, &authed_user, req, path_no_query);
    }
    json_response(
        404,
        &json!({ "code": "not_found", "error": format!("unhandled route {path}") }),
    )
}

fn handle_auth(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
    path: &str,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    match (req.method, path) {
        (HttpMethod::Post, "/auth/challenge") => {
            let fp = body.get("fingerprint").and_then(Value::as_str);
            let Some(fp) = fp.filter(|fp| srv.user_by_fingerprint.contains_key(*fp)) else {
                return refusal(404, "Unknown fingerprint");
            };
            let seq = srv.alloc_seq();
            let challenge = format!("{seq:064x}");
            srv.pending_auth_challenges
                .insert(fp.to_owned(), challenge.clone());
            json_response(200, &json!({ "challenge": challenge }))
        }
        (HttpMethod::Post, "/auth/verify") => handle_auth_verify(srv, &body),
        (HttpMethod::Post, "/auth/logout") => {
            if let Some(tok) = bearer_token(&req.headers) {
                srv.sessions.remove(tok);
                srv.session_fingerprints.remove(tok);
                srv.expired_sessions.remove(tok);
            }
            json_response(200, &json!({ "ok": true }))
        }
        (HttpMethod::Post, "/auth/ws-ticket") => {
            let uid = match resolve_authenticated_user(srv, device_id, req) {
                Ok(uid) => uid,
                Err(resp) => return resp,
            };
            let seq = srv.alloc_seq();
            let ticket = format!("sim-ws-tkt-{seq}");
            srv.ws_tickets.insert(ticket.clone(), uid);
            json_response(200, &json!({ "ticket": ticket }))
        }
        _ => json_response(404, &json!({ "error": "unknown auth route" })),
    }
}

fn handle_auth_verify(srv: &mut SimServer, body: &Value) -> HttpResponse {
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or("");
    let sig = body.get("signature").and_then(Value::as_str).unwrap_or("");
    let Some(challenge) = srv.pending_auth_challenges.remove(fp) else {
        srv.audit.auth_signature_rejections = srv.audit.auth_signature_rejections.saturating_add(1);
        return json_response(
            401,
            &json!({ "authenticated": false, "error": "Missing or expired auth challenge" }),
        );
    };
    let (Some(real_uid), Some(public_key)) = (
        srv.user_by_fingerprint.get(fp).cloned(),
        srv.signing_public_keys.get(fp),
    ) else {
        srv.audit.auth_signature_rejections = srv.audit.auth_signature_rejections.saturating_add(1);
        return json_response(
            404,
            &json!({ "authenticated": false, "error": "Unknown fingerprint" }),
        );
    };
    if let Err(err_msg) =
        verify_auth_challenge_signature(SIM_API_ORIGIN, &challenge, fp, sig, public_key)
    {
        srv.audit.auth_signature_rejections = srv.audit.auth_signature_rejections.saturating_add(1);
        return json_response(401, &json!({ "authenticated": false, "error": err_msg }));
    }

    let uid = if let Some(spoof) = srv.faults.spoof_next_auth_user_id.take() {
        srv.audit.adversarial_attacks_injected =
            srv.audit.adversarial_attacks_injected.saturating_add(1);
        spoof
    } else {
        real_uid
    };
    let seq = srv.alloc_seq();
    let token = format!("sim-tok-{seq}");
    let ticket = format!("sim-ws-tkt-{seq}");
    srv.sessions.insert(token.clone(), uid.clone());
    srv.session_fingerprints
        .insert(token.clone(), fp.to_owned());
    srv.ws_tickets.insert(ticket.clone(), uid.clone());
    let (org_id, device_head) = srv.account_auth_metadata(&uid);
    let mut payload = json!({
        "authenticated": true,
        "token": token,
        "userId": uid,
        "wsTicket": ticket,
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some(org_id) = org_id {
            obj.insert("organizationId".to_owned(), Value::String(org_id));
        }
        if let Some(head) = device_head {
            obj.insert("userDeviceHead".to_owned(), head);
        }
    }
    json_response(200, &payload)
}

fn handle_document_dek_log(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    path_no_query: &str,
    query: &str,
) -> HttpResponse {
    let doc_id = path_no_query
        .strip_prefix("/documents/")
        .and_then(|s| s.strip_suffix("/dek-log"))
        .unwrap_or("");
    let Some(doc) = srv.documents.get(doc_id).cloned() else {
        return json_response(
            404,
            &json!({ "code": "document_not_found", "error": "missing doc" }),
        );
    };
    audit_org_access(srv, device_id, &doc.organization_id);
    if !user_can_read_document(srv, &doc, authed_user) {
        return json_response(403, &json!({ "error": "Forbidden" }));
    }
    let q_u64 = |name: &str| {
        query
            .split('&')
            .find_map(|p| p.strip_prefix(&format!("{name}=")))
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0)
    };
    let after_epoch = q_u64("afterKeyEpoch");
    let keyring_for = q_u64("keyringForEpoch");
    let mut bundles: Vec<Value> = doc.historical_content_key_bundles.clone();
    if let Some(cur) = srv
        .projections
        .documents
        .get(doc_id)
        .and_then(|p| p.projection.get("contentKeyBundle"))
        .filter(|v| v.is_object())
    {
        let cur_ep = cur
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if !bundles
            .iter()
            .any(|b| b.get("contentKeyEpoch").and_then(Value::as_u64) == Some(cur_ep))
        {
            bundles.push(cur.clone());
        }
    }
    bundles.sort_by_key(|b| {
        b.get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(0)
    });
    let epochs: Vec<Value> = bundles
        .into_iter()
        .filter_map(|b| {
            let ep = b.get("contentKeyEpoch").and_then(Value::as_u64)?;
            if ep <= after_epoch {
                return None;
            }
            let targets: Vec<Value> = b
                .get("targets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|t| {
                    t.get("containerId")
                        .and_then(Value::as_str)
                        .is_some_and(|cid| {
                            doc.linked_container_ids.iter().any(|linked| linked == cid)
                                && (!srv.has_tracked_container_grants()
                                    || srv.effective_container_access(cid, authed_user).is_some())
                        })
                })
                .cloned()
                .collect();
            let keyring = if keyring_for > 0 && ep == keyring_for {
                b.get("sealedKeyring").cloned().unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            Some(json!({
                "contentKeyCommitment": b.get("contentKeyCommitment").unwrap_or(&Value::Null),
                "contentKeyEpoch": ep,
                "linkSetManifestHash": b.get("linkSetManifestHash").unwrap_or(&Value::Null),
                "predecessorBridge": b.get("predecessorBridge").cloned().unwrap_or(Value::Null),
                "sealedKeyring": keyring,
                "signedBundle": b.get("signedBundle").unwrap_or(&Value::Null),
                "targetHash": b.get("targetHash").unwrap_or(&Value::Null),
                "targets": targets,
            }))
        })
        .collect();
    json_response(
        200,
        &json!({ "documentId": doc_id, "epochs": epochs, "hasMore": false }),
    )
}

fn handle_purge_proof(srv: &SimServer, path: &str) -> HttpResponse {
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
        json_response(404, &json!({ "error": "not purged" }))
    }
}

/// Returns historical content-key bundles cited by `updates_out` (strictly older
/// than `planned_epoch`) with `sealedKeyring` nulled, or `409 document_sync_state_stale`
/// when any pulled update cites an epoch newer than `planned_epoch` (`syncPullResponse.ts:66-194`).
pub(crate) fn cited_historical_bundles(
    doc: &crate::server_types::SimServerDocument,
    planned_epoch: u64,
    updates_out: &[Value],
) -> Result<Vec<Value>, HttpResponse> {
    let cited: std::collections::BTreeSet<u64> = updates_out
        .iter()
        .filter_map(|u| {
            u.pointer("/writeHeader/contentKeyEpoch")
                .and_then(Value::as_u64)
        })
        .collect();
    if cited.iter().any(|&ep| ep > planned_epoch) {
        return Err(json_response(
            409,
            &json!({
                "code": "document_sync_state_stale",
                "error": "Document content key changed while building sync response",
            }),
        ));
    }
    Ok(doc
        .historical_content_key_bundles
        .iter()
        .filter(|b| {
            b.get("contentKeyEpoch")
                .and_then(Value::as_u64)
                .is_some_and(|ep| ep >= 1 && ep < planned_epoch && cited.contains(&ep))
        })
        .map(|b| {
            let mut stripped = b.clone();
            if let Some(obj) = stripped.as_object_mut() {
                obj.insert("sealedKeyring".to_owned(), Value::Null);
            }
            stripped
        })
        .collect())
}
