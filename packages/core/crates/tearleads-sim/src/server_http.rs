//! Stateful simulated Tearleads HTTP API implementing [`HttpPort`] for auth,
//! container/document discovery, document sync, blob/attachment sync, and purge proofs.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};

use crate::rng::{SimClock, format_utc_iso_ms};
use crate::server_http_blobs::{handle_blob_route, handle_r2_signed_request};
use crate::server_http_docs::{handle_document_sync, handle_purge_proof};
use crate::server_types::{SimServer, SimServerContainer};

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
        if srv.faults.partitioned_devices.contains(&self.device_id) {
            return Err(PortError::Network("simulated network partition".to_owned()));
        }
        srv.audit.total_http_requests = srv.audit.total_http_requests.saturating_add(1);

        if req.url.starts_with(SIM_R2_ORIGIN) {
            return Ok(handle_r2_signed_request(&mut srv, req));
        }
        let Some(path) = req.url.strip_prefix(SIM_API_ORIGIN) else {
            return Err(PortError::Io(format!("unexpected origin: {}", req.url)));
        };

        if let Some(rem) = srv.faults.transient_500_remaining.get_mut(&self.device_id)
            && *rem > 0
            && !path.starts_with("/auth/")
        {
            *rem -= 1;
            return Ok(json_response(
                500,
                &json!({ "code": "transient_sim_fault", "error": "injected 500" }),
            ));
        }

        let now_iso = format_utc_iso_ms(self.clock.cluster_ms());
        Ok(route_api_request(
            &mut srv,
            &self.device_id,
            req,
            path,
            &now_iso,
        ))
    }
}

fn route_api_request(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
    path: &str,
    now_iso: &str,
) -> HttpResponse {
    if path.starts_with("/auth/") {
        return handle_auth(srv, req, path);
    }
    let Some(tok) = bearer_token(&req.headers) else {
        return json_response(
            401,
            &json!({ "code": "unauthorized", "error": "missing bearer token" }),
        );
    };
    let Some(authed_user) = srv.sessions.get(tok).cloned() else {
        return json_response(
            401,
            &json!({ "code": "session_invalid", "error": "invalid session" }),
        );
    };

    if req.method == HttpMethod::Post && path == "/containers/parent-lanes/query" {
        return handle_parent_lanes(srv, device_id, req);
    }
    if req.method == HttpMethod::Post && path == "/containers/documents/query" {
        return handle_document_lanes(srv, device_id, req);
    }
    if req.method == HttpMethod::Post && path.starts_with("/documents/") && path.ends_with("/sync")
    {
        return handle_document_sync(srv, device_id, &authed_user, req, path, now_iso);
    }
    let path_no_query = path.split('?').next().unwrap_or(path);
    if req.method == HttpMethod::Get
        && path_no_query.starts_with("/documents/")
        && path_no_query.ends_with("/purge")
    {
        return handle_purge_proof(srv, path_no_query);
    }
    if path.starts_with("/blobs/") || path.ends_with("/attachments") {
        return handle_blob_route(srv, device_id, req, path);
    }
    json_response(
        404,
        &json!({ "code": "not_found", "error": format!("unhandled route {path}") }),
    )
}

fn handle_auth(srv: &mut SimServer, req: &HttpRequest, path: &str) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    match (req.method, path) {
        (HttpMethod::Post, "/auth/challenge") => {
            let seq = srv.alloc_seq();
            json_response(200, &json!({ "challenge": format!("{seq:064x}") }))
        }
        (HttpMethod::Post, "/auth/verify") => {
            let fp = body
                .get("fingerprint")
                .and_then(Value::as_str)
                .unwrap_or("");
            let real_uid = srv
                .user_by_fingerprint
                .get(fp)
                .cloned()
                .unwrap_or_else(|| "user-unknown".to_owned());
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
            srv.ws_tickets.insert(ticket.clone(), uid.clone());
            json_response(
                200,
                &json!({
                    "authenticated": true,
                    "token": token,
                    "userId": uid,
                    "wsTicket": ticket,
                }),
            )
        }
        (HttpMethod::Post, "/auth/logout") => {
            if let Some(tok) = bearer_token(&req.headers) {
                srv.sessions.remove(tok);
            }
            json_response(200, &json!({ "ok": true }))
        }
        (HttpMethod::Post, "/auth/ws-ticket") => {
            let Some(tok) = bearer_token(&req.headers) else {
                return json_response(401, &json!({ "error": "unauthorized" }));
            };
            let Some(uid) = srv.sessions.get(tok).cloned() else {
                return json_response(401, &json!({ "error": "invalid session" }));
            };
            let seq = srv.alloc_seq();
            let ticket = format!("sim-ws-tkt-{seq}");
            srv.ws_tickets.insert(ticket.clone(), uid);
            json_response(200, &json!({ "ticket": ticket }))
        }
        _ => json_response(404, &json!({ "error": "unknown auth route" })),
    }
}

fn handle_parent_lanes(srv: &mut SimServer, device_id: &str, req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let lanes = body
        .get("lanes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut results = Vec::new();
    for lane in &lanes {
        let lane_id = lane["laneId"].as_str().unwrap_or("");
        let parent_id = lane["parentId"].as_str();
        let ids_only = lane["idsOnly"].as_bool().unwrap_or(false);
        if let Some(pid) = parent_id
            && let Some(c) = srv.containers.get(pid).cloned()
        {
            audit_org_access(srv, device_id, &c.organization_id);
        }
        let mut items = Vec::new();
        let mut tombstones = Vec::new();
        for c in srv.containers.values() {
            if c.parent_id.as_deref() != parent_id {
                continue;
            }
            if c.revoked && !srv.faults.dishonest_replay_revoked_containers {
                if !ids_only {
                    tombstones.push(json!({
                        "containerId": c.id,
                        "parentId": c.parent_id,
                        "reason": "access_revoked",
                        "updatedAt": c.updated_at,
                    }));
                }
            } else {
                items.push(container_lane_item_json(c, ids_only));
            }
        }
        let lane_res = if ids_only {
            json!({
                "laneId": lane_id,
                "idsPage": { "items": items, "hasMore": false, "nextWatermark": Value::Null },
            })
        } else {
            json!({
                "laneId": lane_id,
                "page": {
                    "items": items,
                    "tombstones": tombstones,
                    "hasMore": false,
                    "nextWatermark": Value::Null,
                },
            })
        };
        results.push(lane_res);
    }
    json_response(200, &json!({ "results": results }))
}

fn container_lane_item_json(c: &SimServerContainer, ids_only: bool) -> Value {
    if ids_only {
        return json!({
            "id": c.id,
            "organizationId": c.organization_id,
            "parentId": c.parent_id,
            "effectiveAccessLevel": "admin",
            "systemSlot": Value::Null,
        });
    }
    json!({
        "id": c.id,
        "organizationId": c.organization_id,
        "parentId": c.parent_id,
        "systemSlot": Value::Null,
        "metadataDocumentId": format!("meta-{}", c.id),
        "effectiveAccessLevel": "admin",
        "restorationId": c.restoration_id,
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": c.updated_at,
    })
}

fn handle_document_lanes(srv: &mut SimServer, device_id: &str, req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let lanes = body
        .get("lanes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut results = Vec::new();
    for lane in &lanes {
        let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
        let cid = lane
            .get("containerId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if let Some(c) = srv.containers.get(cid).cloned() {
            audit_org_access(srv, device_id, &c.organization_id);
        }
        let mut items = Vec::new();
        for doc in srv.documents.values() {
            if !doc.linked_container_ids.iter().any(|id| id == cid) {
                continue;
            }
            if doc.purge_proof.is_some() && !srv.faults.dishonest_relist_purged_docs {
                continue;
            }
            items.push(json!({
                "id": doc.id,
                "currentAccessEpoch": doc.access_epoch,
                "currentAccessStateHash": doc.manifest_hash,
                "effectiveAccessLevel": "write",
                "linkedContainerIds": doc.linked_container_ids,
                "updateCount": doc.updates.len(),
                "createdAt": "2026-04-01T00:00:00.000Z",
                "updatedAt": doc.updated_at,
            }));
        }
        results.push(json!({
            "laneId": lane_id,
            "page": {
                "items": items,
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": Value::Null,
            },
        }));
    }
    json_response(200, &json!({ "results": results }))
}
