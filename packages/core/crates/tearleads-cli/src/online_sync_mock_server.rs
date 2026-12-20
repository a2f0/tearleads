use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{Map, Value, json};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::error::CliError;
use crate::online_sync_mock_attachments::{
    damage_bundles, empty_policy_evidence, handle_doc_lanes, memberships_payload,
};
use crate::online_sync_mock_crypto::{
    BLOB_ATT_ID, BuiltContainer, CTR_ROOT, DOC_NOTE, NOW, ORG_PERSONAL, USER_ID,
};
use crate::online_sync_mock_docs::{MockSyncDataset, build_dataset};

#[derive(Default)]
pub(crate) struct MockSyncCounters {
    pub(crate) total_requests: AtomicUsize,
    pub(crate) attachment_requests: AtomicUsize,
    pub(crate) blob_download_requests: AtomicUsize,
    pub(crate) logout_calls: AtomicUsize,
    pub(crate) fail_container_projection: AtomicBool,
    pub(crate) fail_doc_projection: AtomicBool,
    /// Folders and documents that are served with a broken signature.
    pub(crate) damaged: Mutex<Vec<String>>,
}

pub(crate) struct OnlineSyncMockServer {
    pub(crate) origin: String,
    pub(crate) counters: Arc<MockSyncCounters>,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl OnlineSyncMockServer {
    pub(crate) fn start(entropy_fill: u8, expected_sign_origin: String) -> Result<Self, CliError> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let sign_origin = if expected_sign_origin.is_empty() {
            origin.clone()
        } else {
            expected_sign_origin
        };
        let dataset = Arc::new(build_dataset(entropy_fill, sign_origin)?);
        let counters = Arc::new(MockSyncCounters::default());
        let stop = Arc::new(AtomicBool::new(false));
        let counters_bg = Arc::clone(&counters);
        let stop_bg = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        handle_conn(&mut stream, &dataset, &counters_bg);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            origin,
            counters,
            stop,
            handle: Some(handle),
        })
    }

    pub(crate) fn reset_counters(&self) {
        self.counters.total_requests.store(0, Ordering::Relaxed);
        self.counters
            .attachment_requests
            .store(0, Ordering::Relaxed);
        self.counters
            .blob_download_requests
            .store(0, Ordering::Relaxed);
        self.counters.logout_calls.store(0, Ordering::Relaxed);
    }
}

impl Drop for OnlineSyncMockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

enum RespBody {
    Json(Value),
    Raw(Vec<u8>),
}

fn handle_conn(stream: &mut TcpStream, ds: &MockSyncDataset, counters: &MockSyncCounters) {
    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).is_err() {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("");
    let path = raw_path.split('?').next().unwrap_or(raw_path);
    let mut content_len = 0_usize;
    let mut authed = false;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line == "\r\n" || line.is_empty() {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            content_len = v.trim().parse().unwrap_or(0);
        }
        if lower.starts_with("authorization: bearer tok-sync") {
            authed = true;
        }
    }
    let mut body_bytes = vec![0_u8; content_len];
    if content_len > 0 && reader.read_exact(&mut body_bytes).is_err() {
        return;
    }
    let body: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
    counters.total_requests.fetch_add(1, Ordering::Relaxed);

    let (status, resp) = route_request(method, path, authed, &body, ds, counters);
    let (ctype, payload) = match resp {
        RespBody::Json(mut val) => {
            damage_bundles(&mut val, &counters.damaged);
            ("application/json", val.to_string().into_bytes())
        }
        RespBody::Raw(raw) => ("application/octet-stream", raw),
    };
    let header = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: {ctype}\r\nX-Tearleads-Api-Version: 7\r\nServer-Timing: total;dur=2.4, db;dur=0.8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&payload);
    let _ = stream.flush();
}

fn route_request(
    method: &str,
    path: &str,
    authed: bool,
    body: &Value,
    ds: &MockSyncDataset,
    counters: &MockSyncCounters,
) -> (u16, RespBody) {
    match (method, path) {
        ("POST", "/auth/challenge") => (
            200,
            RespBody::Json(json!({ "challenge": ds.challenge_hex })),
        ),
        ("POST", "/auth/verify") => verify_auth(body, ds),
        ("POST", "/auth/logout") if authed => {
            counters.logout_calls.fetch_add(1, Ordering::Relaxed);
            (200, RespBody::Json(json!({ "ok": true })))
        }
        ("GET", "/organization-memberships") if authed => {
            (200, RespBody::Json(memberships_payload()))
        }
        ("GET", p) if authed && p == format!("/auth/device-states/{USER_ID}") => (
            200,
            RespBody::Json(json!({
                "head": { "version": 1, "stateHash": ds.fx.device_state_hash },
                "links": [ds.fx.device_link_v1],
            })),
        ),
        ("GET", "/auth/device-state/keys") if authed => (
            200,
            RespBody::Json(json!({
                "head": { "version": 1, "stateHash": ds.fx.device_state_hash },
                "keyEnvelopes": ds.fx.device_key_envelopes,
                "sealedUserKeyring": Value::Null,
            })),
        ),
        ("POST", "/containers/parent-lanes/query") if authed => {
            (200, RespBody::Json(handle_parent_lanes(body, ds)))
        }
        ("POST", "/containers/writer-projections/query") if authed => (
            200,
            RespBody::Json(handle_container_projections(
                body,
                ds,
                counters.fail_container_projection.load(Ordering::Relaxed),
            )),
        ),
        ("POST", "/containers/documents/query") if authed => {
            (200, RespBody::Json(handle_doc_lanes(body, ds)))
        }
        ("POST", "/documents/writer-projections/query") if authed => (
            200,
            RespBody::Json(handle_doc_projections(
                body,
                ds,
                counters.fail_doc_projection.load(Ordering::Relaxed),
            )),
        ),
        ("POST", p) if authed && p.starts_with("/documents/") && p.ends_with("/sync") => {
            let doc_id = p
                .trim_start_matches("/documents/")
                .trim_end_matches("/sync");
            (200, RespBody::Json(handle_doc_sync(doc_id, body, ds)))
        }
        ("GET", p) if authed && p.starts_with("/documents/") && p.ends_with("/attachments") => {
            counters.attachment_requests.fetch_add(1, Ordering::Relaxed);
            let doc_id = p
                .trim_start_matches("/documents/")
                .trim_end_matches("/attachments");
            let resp = if doc_id == DOC_NOTE {
                ds.attachment.list_json.clone()
            } else {
                json!([])
            };
            (200, RespBody::Json(resp))
        }
        ("GET", p) if authed && p == format!("/blobs/{BLOB_ATT_ID}/download") => {
            counters
                .blob_download_requests
                .fetch_add(1, Ordering::Relaxed);
            (200, RespBody::Json(ds.attachment.download_meta.clone()))
        }
        ("GET", p) if authed && p == format!("/blobs/{BLOB_ATT_ID}/bytes") => {
            let mut bytes = ds.attachment.encrypted_bytes.clone();
            if counters
                .damaged
                .lock()
                .is_ok_and(|ids| ids.iter().any(|id| id == BLOB_ATT_ID))
                && let Some(first) = bytes.first_mut()
            {
                *first ^= 0xFF;
            }
            (200, RespBody::Raw(bytes))
        }
        _ => (404, RespBody::Json(json!({ "error": "not found" }))),
    }
}

fn verify_auth(body: &Value, ds: &MockSyncDataset) -> (u16, RespBody) {
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or("");
    let sig_b64 = body.get("signature").and_then(Value::as_str).unwrap_or("");
    let ok = fp == ds.fx.root_sign_fp
        && decode_canonical_base64(sig_b64).is_some_and(|sig| {
            auth_challenge_signing_bytes(&ds.sign_origin, &ds.challenge_hex, fp)
                .is_ok_and(|msg| ml_dsa87_verify(&sig, &msg, &ds.fx.root_sign_pk, &[]))
        });
    if ok {
        (
            200,
            RespBody::Json(json!({
                "authenticated": true, "token": "tok-sync", "userId": USER_ID,
                "organizationId": ORG_PERSONAL, "rootContainerId": CTR_ROOT, "isRoot": false,
            })),
        )
    } else {
        (401, RespBody::Json(json!({ "error": "invalid signature" })))
    }
}

fn handle_parent_lanes(body: &Value, ds: &MockSyncDataset) -> Value {
    let lanes = body
        .get("lanes")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let results: Vec<Value> = lanes
        .iter()
        .map(|lane| {
            let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
            let parent_id = lane.get("parentId").and_then(Value::as_str);
            let ids_only = lane
                .get("idsOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if ids_only {
                let items: Vec<Value> = ds
                    .containers
                    .values()
                    .filter(|c| c.parent_id.as_deref() == parent_id)
                    .map(|c| {
                        json!({
                            "id": c.id, "organizationId": c.org_id, "parentId": c.parent_id,
                            "systemSlot": Value::Null, "effectiveAccessLevel": "admin",
                        })
                    })
                    .collect();
                return json!({
                    "laneId": lane_id,
                    "idsPage": {
                        "items": items, "hasMore": false, "nextWatermark": Value::Null,
                    }
                });
            }
            let items: Vec<Value> = ds
                .containers
                .values()
                .filter(|c| c.parent_id.as_deref() == parent_id)
                .map(|c| {
                    json!({
                        "id": c.id, "organizationId": c.org_id, "parentId": c.parent_id,
                        "systemSlot": Value::Null, "metadataDocumentId": c.meta_doc_id,
                        "effectiveAccessLevel": "admin", "restorationId": Value::Null,
                        "createdAt": NOW, "updatedAt": NOW,
                    })
                })
                .collect();
            json!({
                "laneId": lane_id,
                "page": {
                    "items": items, "tombstones": [], "nextCursor": Value::Null,
                    "hasMore": false,
                    "watermark": { "revision": "rev-1", "updatedAt": NOW, "cursor": Value::Null },
                }
            })
        })
        .collect();
    json!({ "results": results })
}

fn container_chain<'a>(ds: &'a MockSyncDataset, cid: &str) -> Vec<&'a BuiltContainer> {
    let mut out = Vec::new();
    let mut cur = ds.containers.get(cid);
    while let Some(c) = cur {
        out.push(c);
        cur = c
            .parent_id
            .as_deref()
            .and_then(|pid| ds.containers.get(pid));
    }
    out.reverse();
    out
}

fn insert_served(bundles: &mut Map<String, Value>, bundle: &Value) {
    if let Some(h) = bundle.get("manifestHash").and_then(Value::as_str)
        && let Ok(served) = to_served_access_manifest_bundle(bundle)
    {
        let _ = bundles.insert(h.to_owned(), served);
    }
}

fn handle_container_projections(body: &Value, ds: &MockSyncDataset, fail: bool) -> Value {
    let ids = body
        .get("containerIds")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let mut bundles = Map::new();
    let mut results = Vec::new();
    for cid in ids.iter().filter_map(Value::as_str) {
        if fail {
            results.push(json!({
                "containerId": cid,
                "failure": { "status": 403, "code": "FORBIDDEN", "error": "container access denied" },
            }));
            continue;
        }
        let chain = container_chain(ds, cid);
        let Some(leaf) = chain.last().copied() else {
            continue;
        };
        let path_hashes: Vec<Value> = chain
            .iter()
            .map(|c| {
                insert_served(&mut bundles, &c.bundle);
                Value::String(c.manifest_hash.clone())
            })
            .collect();
        let keks: Vec<Value> = chain.iter().map(|c| c.kek_level.clone()).collect();
        insert_served(&mut bundles, &leaf.meta_doc.bundle);
        results.push(json!({
            "containerId": cid,
            "projection": {
                "containerId": cid, "organizationId": leaf.org_id,
                "path": path_hashes, "containerKeks": keks,
            },
            "metadataDocument": {
                "documentId": leaf.meta_doc.id,
                "documentManifest": leaf.meta_doc.manifest_hash,
                "documentManifestHistory": [], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [],
                "documentKekTargets": leaf.meta_doc.kek_targets,
                "contentKeyBundle": leaf.meta_doc.content_key_bundle,
            },
        }));
    }
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": empty_policy_evidence(),
        "results": results,
    })
}

fn handle_doc_projections(body: &Value, ds: &MockSyncDataset, fail: bool) -> Value {
    let ids = body
        .get("documentIds")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let mut bundles = Map::new();
    let mut results = Vec::new();
    for did in ids.iter().filter_map(Value::as_str) {
        if fail {
            results.push(json!({
                "documentId": did,
                "failure": { "status": 403, "code": "FORBIDDEN", "error": "document access denied" },
            }));
            continue;
        }
        let Some(doc) = ds.docs.get(did) else {
            continue;
        };
        let chain = container_chain(ds, &doc.container_id);
        let path_hashes: Vec<Value> = chain
            .iter()
            .map(|c| {
                insert_served(&mut bundles, &c.bundle);
                Value::String(c.manifest_hash.clone())
            })
            .collect();
        let keks: Vec<Value> = chain.iter().map(|c| c.kek_level.clone()).collect();
        insert_served(&mut bundles, &doc.bundle);
        results.push(json!({
            "documentId": did,
            "projection": {
                "documentId": did, "organizationId": doc.org_id,
                "authorizingContainerPaths": [{
                    "containerId": doc.container_id, "organizationId": doc.org_id,
                    "path": path_hashes, "containerKeks": keks,
                }],
                "documentManifest": doc.manifest_hash,
                "documentManifestHistory": [], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [],
                "documentKekTargets": doc.kek_targets,
                "contentKeyBundle": doc.content_key_bundle,
            },
        }));
    }
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": empty_policy_evidence(),
        "results": results,
    })
}

fn handle_doc_sync(doc_id: &str, body: &Value, ds: &MockSyncDataset) -> Value {
    let processed_through = body.get("processedThroughUpdateId").and_then(Value::as_str);
    let doc = ds.docs.get(doc_id).or_else(|| {
        ds.containers
            .values()
            .find(|c| c.meta_doc.id == doc_id)
            .map(|c| &c.meta_doc)
    });
    let updates = match doc {
        Some(d) if processed_through != d.sync_update.get("id").and_then(Value::as_str) => {
            vec![d.sync_update.clone()]
        }
        _ => Vec::new(),
    };
    let through_id = updates
        .last()
        .and_then(|u| u.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    json!({
        "documentId": doc_id,
        "commitLsn": "0/10",
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": [],
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": updates.len(),
            "throughUpdateId": through_id,
        },
        "updates": updates,
    })
}
