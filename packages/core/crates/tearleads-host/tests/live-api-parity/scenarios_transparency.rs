//! Scenario 9 for the live-API parity suite (`#3771` Gate 3 Slice 7b):
//! - Live Rust↔API witnessed transparency pin advancement & `document_verified_attribution`
//!   coordinate persistence (`transparency_log_id`, `transparency_tree_size`, `transparency_leaf_index`)
//! - Live concurrent pin advance reconciliation via real `GET /transparency/logs/{logId}/proofs/consistency`
//! - Live Rust↔API fault-injection threat matrix: rollback, authenticated ML-DSA-87
//!   equivocation/split-view, tampered inclusion proof, unknown `logId`, and expired witness (`>24h`)

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    unreachable_pub
)]

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort as _, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::document_attribution::list_document_verified_attribution;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::transparency::{
    UnsignedTransparencyCheckpoint, parse_transparency_trust_manifest,
    sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::transparency::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};

use super::harness::{APP_KIND, LiveClient, ProvisionData};

type FaultTransform = Box<dyn FnMut(&HttpRequest, HttpResponse) -> HttpResponse>;

/// Wraps a real [`NativeHttpPort`] talking to the live `@tearleads/api` server,
/// optionally transforming responses to inject authentic protocol faults while
/// letting follow-up proof queries hit the real API untouched.
struct FaultInjectingLiveHttp {
    inner: NativeHttpPort,
    seen_urls: Arc<Mutex<Vec<String>>>,
    transform: Option<FaultTransform>,
}

impl FaultInjectingLiveHttp {
    fn new(api_origin: &str, transform: Option<FaultTransform>) -> Self {
        Self {
            inner: NativeHttpPort::new(NativeHttpConfig::new(api_origin).unwrap()).unwrap(),
            seen_urls: Arc::new(Mutex::new(Vec::new())),
            transform,
        }
    }
}

impl HttpPort for FaultInjectingLiveHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.seen_urls.lock().unwrap().push(request.url.clone());
        let resp = self.inner.send(request)?;
        if let Some(ref mut f) = self.transform {
            Ok(f(request, resp))
        } else {
            Ok(resp)
        }
    }
}

fn flip_first_hex_char(hex: &str) -> String {
    let mut chars: Vec<char> = hex.chars().collect();
    chars[0] = if chars[0] == '0' { '1' } else { '0' };
    chars.into_iter().collect()
}

fn make_authed_fault_client<'a>(
    alice: &LiveClient,
    provision: &ProvisionData,
    http: &'a mut FaultInjectingLiveHttp,
    clock: &'a NativeClock,
) -> SyncHttpClient<'a, FaultInjectingLiveHttp, NativeClock> {
    let manifest = parse_transparency_trust_manifest(&provision.transparency_trust_manifest_json)
        .expect("valid transparency trust manifest");
    let mut client = SyncHttpClient::new(&provision.api_origin, http, clock).unwrap();
    client
        .set_session(alice.engine.session().expect("alice session").clone())
        .unwrap();
    client.set_transparency_manifest(Some(manifest));
    client
}

fn advance_server_log(alice_writer: &mut LiveClient, root_cid: &str) {
    let root_proj = alice_writer.verify_container_projection(root_cid);
    let _ = alice_writer.create_child_container(root_proj.projection);
}

fn fetch_raw_identity_with_known(
    api_origin: &str,
    token: &str,
    user_id: &str,
    log_id: &str,
    seen_size: u64,
    wit_size: u64,
) -> HttpResponse {
    let mut raw_http = NativeHttpPort::new(NativeHttpConfig::new(api_origin).unwrap()).unwrap();
    let known = json!({
        log_id: {
            "seenTreeSize": seen_size,
            "witnessedTreeSize": wit_size,
        }
    })
    .to_string();
    let resp = raw_http
        .send(&HttpRequest {
            method: tearleads_client::ports::HttpMethod::Get,
            url: format!("{api_origin}/auth/user-identity/{user_id}"),
            headers: vec![
                tearleads_client::ports::HttpHeader {
                    name: "Authorization".to_owned(),
                    value: format!("Bearer {token}"),
                },
                tearleads_client::ports::HttpHeader {
                    name: KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER.to_owned(),
                    value: known,
                },
            ],
            body: Vec::new(),
        })
        .expect("raw live GET /auth/user-identity");
    assert_eq!(resp.status, 200, "raw live identity fetch must return 200");
    resp
}

fn assert_honest_pins_and_attribution(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    alice2: &mut LiveClient,
) {
    let pin = get_transparency_log_pin(alice1.store.db_mut(), &provision.transparency_log_id)
        .expect("read transparency pin")
        .expect("Alice1 must persist transparency_log_pins after live boot");
    let seen = pin.latest_seen_checkpoint.unsigned.tree_size;
    let wit = pin
        .latest_witnessed_checkpoint
        .as_ref()
        .expect("witnessed checkpoint pinned")
        .unsigned
        .tree_size;
    assert!(
        wit > 0 && seen >= wit,
        "expected seen ({seen}) >= wit ({wit}) > 0"
    );
    assert_eq!(
        list_security_incidents(alice1.store.db_mut(), 50)
            .unwrap()
            .len(),
        0
    );

    let root_proj = alice1.verify_container_projection(&provision.alice.root_container_id);
    let folder = alice1.create_child_container(root_proj.projection);
    let folder_id = folder.ack.container.container_id;
    let (_a1_local, doc_id) = alice1.create_synced_note(
        &folder_id,
        "tp-attr",
        "Verified transparency attribution text",
    );
    alice2.connect_realtime_and_crawl();
    alice2.engine.request_document_lane_crawl(folder_id);
    alice2.drain_sync();
    let a2_local = alice2.find_local_id(&doc_id);
    alice2
        .engine
        .request_document_sync(a2_local.clone(), doc_id);
    alice2.drain_sync();

    let rows = list_document_verified_attribution(alice2.store.db_mut(), APP_KIND, &a2_local)
        .expect("list_document_verified_attribution");
    assert!(
        rows.iter().any(|row| {
            row.transparency.log_id.as_deref() == Some(provision.transparency_log_id.as_str())
                && row.transparency.tree_size.is_some_and(|s| s > 0)
                && row.transparency.leaf_index.is_some_and(|i| i >= 0)
        }),
        "expected live synced document_verified_attribution with transparency coordinates, got: {rows:?}"
    );
}

struct LiveBridgeArgs {
    req_b: HttpRequest,
    manifest: Arc<tearleads_core::transparency::TransparencyTrustManifest>,
    flight: tearleads_engine::transparency::TransparencyInFlight,
    token: String,
}

fn drive_live_consistency_bridge(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    http_bridge: &mut FaultInjectingLiveHttp,
    args: LiveBridgeArgs,
    clock: NativeClock,
) {
    let t3_resp = http_bridge.send(&args.req_b).unwrap();
    let parsed_t3: Value = serde_json::from_slice(&t3_resp.body).unwrap();
    let now_ms = clock.now_ms();
    let meta = tearleads_engine::transparency::WireVerifyMeta {
        api_origin: provision.api_origin.clone(),
        bearer_token: Some(args.token),
        now_unix_seconds: now_ms / 1_000,
        now_iso: tearleads_engine::keyring::format_unix_ms_iso8601(now_ms),
    };
    let mut step = tearleads_engine::transparency::start_transparency_response_verify_dyn(
        alice1.store.db_mut(),
        args.manifest,
        args.flight,
        &parsed_t3,
        meta,
    )
    .expect("start concurrent bridge verify");
    let mut bridge_calls = 0_usize;
    while let tearleads_engine::transparency::WireVerifyStep::NeedFollowup { request, machine } =
        step
    {
        bridge_calls += 1;
        assert!(
            request.url.contains("/proofs/consistency"),
            "expected live consistency proof URL, got {}",
            request.url
        );
        let live_bridge_resp = http_bridge.send(&request).expect("live consistency GET");
        assert_eq!(live_bridge_resp.status, 200);
        step = machine
            .advance(alice1.store.db_mut(), &live_bridge_resp)
            .expect("live bridge advance");
    }
    assert!(
        bridge_calls >= 1,
        "expected at least one live consistency bridge call"
    );
    assert!(matches!(
        step,
        tearleads_engine::transparency::WireVerifyStep::Complete { .. }
    ));
}

fn capture_advancing_live_responses(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    alice2: &mut LiveClient,
    target_path: &str,
    token: &str,
) -> (HttpResponse, HttpResponse, u64, HttpResponse, u64) {
    let clock = NativeClock;
    let mut http_t1 = FaultInjectingLiveHttp::new(&provision.api_origin, None);
    let (t1_seen, t1_wit) = {
        let mut client = make_authed_fault_client(alice1, provision, &mut http_t1, &clock);
        let _ = client
            .get_json_verified(alice1.store.db_mut(), target_path, true)
            .expect("pin at T1");
        let pin = get_transparency_log_pin(alice1.store.db_mut(), &provision.transparency_log_id)
            .unwrap()
            .unwrap();
        (
            pin.latest_seen_checkpoint.unsigned.tree_size,
            pin.latest_witnessed_checkpoint
                .as_ref()
                .unwrap()
                .unsigned
                .tree_size,
        )
    };
    let resp_at_t1 = fetch_raw_identity_with_known(
        &provision.api_origin,
        token,
        &provision.bob.user_id,
        &provision.transparency_log_id,
        0,
        0,
    );

    advance_server_log(alice2, &provision.alice.root_container_id);
    let resp_at_t2 = fetch_raw_identity_with_known(
        &provision.api_origin,
        token,
        &provision.bob.user_id,
        &provision.transparency_log_id,
        t1_seen,
        t1_wit,
    );
    let t2_seen =
        serde_json::from_slice::<Value>(&resp_at_t2.body).unwrap()["transparencyProof"]["logs"][0]
            ["currentCheckpoint"]["treeSize"]
            .as_u64()
            .unwrap();
    assert!(t2_seen > t1_seen, "expected server log to advance T1 -> T2");

    advance_server_log(alice2, &provision.alice.root_container_id);
    let resp_at_t3_from_t1 = fetch_raw_identity_with_known(
        &provision.api_origin,
        token,
        &provision.bob.user_id,
        &provision.transparency_log_id,
        t1_seen,
        t1_wit,
    );
    let t3_seen = serde_json::from_slice::<Value>(&resp_at_t3_from_t1.body).unwrap()
        ["transparencyProof"]["logs"][0]["currentCheckpoint"]["treeSize"]
        .as_u64()
        .unwrap();
    assert!(t3_seen > t2_seen, "expected server log to advance T2 -> T3");

    (resp_at_t1, resp_at_t2, t2_seen, resp_at_t3_from_t1, t3_seen)
}

fn assert_live_concurrent_pin_bridge(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    alice2: &mut LiveClient,
) -> (HttpResponse, u64) {
    let clock = NativeClock;
    let token = alice1.engine.session().unwrap().token.clone();
    let target_path = format!("/auth/user-identity/{}", provision.bob.user_id);
    let (resp_at_t1, resp_at_t2, t2_seen, resp_at_t3_from_t1, t3_seen) =
        capture_advancing_live_responses(provision, alice1, alice2, &target_path, &token);

    let mut http_t2 = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(move |req, resp| {
            if req.url.contains("/auth/user-identity/") {
                resp_at_t2.clone()
            } else {
                resp
            }
        })),
    );
    let mut http_bridge = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(move |req, resp| {
            if req.url.contains("/auth/user-identity/") {
                resp_at_t3_from_t1.clone()
            } else {
                resp
            }
        })),
    );
    let seen_urls = Arc::clone(&http_bridge.seen_urls);
    let mut req_b = HttpRequest {
        method: tearleads_client::ports::HttpMethod::Get,
        url: format!("{}{target_path}", provision.api_origin),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let manifest = Arc::new(
        parse_transparency_trust_manifest(&provision.transparency_trust_manifest_json).unwrap(),
    );
    let flight = tearleads_engine::transparency::prepare_transparency_request_dyn(
        alice1.store.db_mut(),
        &manifest,
        &mut req_b,
        &target_path,
        None,
    )
    .unwrap()
    .unwrap();

    // Concurrent request A advances durable pin T1 -> T2 while request B is in flight.
    {
        let mut client_a = make_authed_fault_client(alice1, provision, &mut http_t2, &clock);
        let _ = client_a
            .get_json_verified(alice1.store.db_mut(), &target_path, true)
            .expect("concurrent request A commits T2");
    }
    assert_eq!(
        get_transparency_log_pin(alice1.store.db_mut(), &provision.transparency_log_id)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        t2_seen
    );

    drive_live_consistency_bridge(
        provision,
        alice1,
        &mut http_bridge,
        LiveBridgeArgs {
            req_b,
            manifest,
            flight,
            token,
        },
        clock,
    );
    assert!(
        seen_urls
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.contains("/proofs/consistency")),
        "expected live /proofs/consistency call"
    );
    assert_eq!(
        get_transparency_log_pin(alice1.store.db_mut(), &provision.transparency_log_id)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        t3_seen
    );
    assert_eq!(
        list_security_incidents(alice1.store.db_mut(), 50)
            .unwrap()
            .len(),
        0
    );
    (resp_at_t1, t3_seen)
}

fn assert_live_rollback(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    target_path: &str,
    resp_at_t1: HttpResponse,
    pinned_t3: u64,
) {
    let clock = NativeClock;
    let mut http_rb = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(move |_, _| resp_at_t1.clone())),
    );
    let err_rb = {
        let mut client = make_authed_fault_client(alice1, provision, &mut http_rb, &clock);
        client
            .get_json_verified(alice1.store.db_mut(), target_path, true)
            .unwrap_err()
    };
    assert!(
        matches!(err_rb, SyncError::TransparencySecurityViolation(_)),
        "rollback must fire TransparencySecurityViolation, got {err_rb:?}"
    );
    assert!(
        list_security_incidents(alice1.store.db_mut(), 50)
            .unwrap()
            .iter()
            .any(|i| i.code == "rollback")
    );
    assert_eq!(
        get_transparency_log_pin(alice1.store.db_mut(), &provision.transparency_log_id)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        pinned_t3
    );
}

fn assert_live_equivocation(provision: &ProvisionData, alice1: &mut LiveClient, target_path: &str) {
    let clock = NativeClock;
    let sk = provision.transparency_test_log_signing_sk.clone();
    let mut http_eq = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(move |_, mut resp| {
            let mut body: Value = serde_json::from_slice(&resp.body).unwrap();
            let cur = &mut body["transparencyProof"]["logs"][0]["currentCheckpoint"];
            let forged_unsigned = UnsignedTransparencyCheckpoint {
                log_id: cur["logId"].as_str().unwrap().to_owned(),
                tree_size: cur["treeSize"].as_u64().unwrap(),
                log_root: flip_first_hex_char(cur["logRoot"].as_str().unwrap()),
                map_root: cur["mapRoot"].as_str().map(str::to_owned),
                issued_at: cur["issuedAt"].as_str().unwrap().to_owned(),
                log_key_fingerprint: cur["logKeyFingerprint"].as_str().unwrap().to_owned(),
            };
            let forged =
                sign_transparency_checkpoint(forged_unsigned, &sk, &[], true, None).unwrap();
            *cur = serde_json::from_str(&forged.to_canonical_json().unwrap()).unwrap();
            resp.body = serde_json::to_vec(&body).unwrap();
            resp
        })),
    );
    let err_eq = {
        let mut client = make_authed_fault_client(alice1, provision, &mut http_eq, &clock);
        client
            .get_json_verified(alice1.store.db_mut(), target_path, true)
            .unwrap_err()
    };
    assert!(
        matches!(err_eq, SyncError::TransparencySecurityViolation(_)),
        "authenticated split-view must fire TransparencySecurityViolation, got {err_eq:?}"
    );
    assert!(
        list_security_incidents(alice1.store.db_mut(), 50)
            .unwrap()
            .iter()
            .any(|i| i.code == "equivocation")
    );
}

fn assert_live_tamper_and_unknown_log(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    target_path: &str,
) {
    let clock = NativeClock;
    let mut http_tamper = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(|_, mut resp| {
            let mut body: Value = serde_json::from_slice(&resp.body).unwrap();
            let inc = &mut body["transparencyProof"]["logs"][0]["inclusions"][0];
            if let Some(first_node) = inc["auditPath"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .map(flip_first_hex_char)
            {
                inc["auditPath"][0] = Value::String(first_node);
            } else {
                let flipped = flip_first_hex_char(inc["leafHash"].as_str().unwrap());
                inc["leafHash"] = Value::String(flipped);
            }
            resp.body = serde_json::to_vec(&body).unwrap();
            resp
        })),
    );
    let err_tamper = {
        let mut client = make_authed_fault_client(alice1, provision, &mut http_tamper, &clock);
        client
            .get_json_verified(alice1.store.db_mut(), target_path, true)
            .unwrap_err()
    };
    assert!(
        matches!(err_tamper, SyncError::TransparencyProofRefused(_)),
        "tampered inclusion proof must return TransparencyProofRefused, got {err_tamper:?}"
    );

    let mut http_unknown = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(|_, mut resp| {
            let mut body: Value = serde_json::from_slice(&resp.body).unwrap();
            let bundle = &mut body["transparencyProof"]["logs"][0];
            bundle["logId"] = Value::String("transparency.tearleads.com/v1/rogue".to_owned());
            bundle["currentCheckpoint"]["logId"] =
                Value::String("transparency.tearleads.com/v1/rogue".to_owned());
            bundle["witnessedCheckpoint"]["logId"] =
                Value::String("transparency.tearleads.com/v1/rogue".to_owned());
            resp.body = serde_json::to_vec(&body).unwrap();
            resp
        })),
    );
    let err_unknown = {
        let mut client = make_authed_fault_client(alice1, provision, &mut http_unknown, &clock);
        client
            .get_json_verified(alice1.store.db_mut(), target_path, true)
            .unwrap_err()
    };
    assert!(
        matches!(err_unknown, SyncError::TransparencyProofRefused(_)),
        "unknown logId must return TransparencyProofRefused, got {err_unknown:?}"
    );
}

fn assert_live_expired_witness(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    alice2: &mut LiveClient,
    target_path: &str,
    pinned_t3: u64,
) {
    let clock = NativeClock;
    advance_server_log(alice2, &provision.alice.root_container_id);
    let incidents_before = list_security_incidents(alice1.store.db_mut(), 50)
        .unwrap()
        .len();
    let wit_id = provision.transparency_test_witness_id.clone();
    let wit_seed = *provision.transparency_test_witness_seed;
    let stale_ts = (clock.now_ms() / 1_000).saturating_sub(90_000);
    let mut http_stale = FaultInjectingLiveHttp::new(
        &provision.api_origin,
        Some(Box::new(move |_, mut resp| {
            let mut body: Value = serde_json::from_slice(&resp.body).unwrap();
            let wit_cp = &mut body["transparencyProof"]["logs"][0]["witnessedCheckpoint"];
            let unsigned = UnsignedTransparencyCheckpoint {
                log_id: wit_cp["logId"].as_str().unwrap().to_owned(),
                tree_size: wit_cp["treeSize"].as_u64().unwrap(),
                log_root: wit_cp["logRoot"].as_str().unwrap().to_owned(),
                map_root: wit_cp["mapRoot"].as_str().map(str::to_owned),
                issued_at: wit_cp["issuedAt"].as_str().unwrap().to_owned(),
                log_key_fingerprint: wit_cp["logKeyFingerprint"].as_str().unwrap().to_owned(),
            };
            let note_body = unsigned.to_c2sp_note_body().unwrap();
            let cosig =
                sign_witness_cosignature_ed25519(&wit_id, &wit_seed, &note_body, stale_ts).unwrap();
            wit_cp["witnessCosignatures"] = json!([{
                "witnessId": cosig.witness_id,
                "algorithm": "ed25519-cosignature-v1",
                "timestampUnixSeconds": cosig.timestamp_unix_seconds,
                "signature": cosig.signature,
            }]);
            resp.body = serde_json::to_vec(&body).unwrap();
            resp
        })),
    );
    let err_stale = {
        let mut client = make_authed_fault_client(alice1, provision, &mut http_stale, &clock);
        client
            .get_json_verified(alice1.store.db_mut(), target_path, true)
            .unwrap_err()
    };
    assert!(
        matches!(err_stale, SyncError::TransparencyWitnessFreshnessExpired(_)),
        "expired witness >24h must return TransparencyWitnessFreshnessExpired, got {err_stale:?}"
    );
    assert!(
        get_transparency_log_pin(alice1.store.db_mut(), &provision.transparency_log_id)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size
            > pinned_t3,
        "expired witness must still commit monotonic seen pin past T3"
    );
    assert_eq!(
        list_security_incidents(alice1.store.db_mut(), 50)
            .unwrap()
            .len(),
        incidents_before,
        "expired witness must not record false security incidents"
    );
}

fn assert_live_fault_matrix(
    provision: &ProvisionData,
    alice1: &mut LiveClient,
    alice2: &mut LiveClient,
    resp_at_t1: HttpResponse,
    pinned_t3: u64,
) {
    let target_path = format!("/auth/user-identity/{}", provision.bob.user_id);
    assert_live_rollback(provision, alice1, &target_path, resp_at_t1, pinned_t3);
    assert_live_equivocation(provision, alice1, &target_path);
    assert_live_tamper_and_unknown_log(provision, alice1, &target_path);
    assert_live_expired_witness(provision, alice1, alice2, &target_path, pinned_t3);
}

pub fn run_transparency_live_enforcement_and_threat_matrix_scenario(provision: &ProvisionData) {
    let mut alice1 = LiveClient::boot(
        "s9-tp-alice1",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        901,
    );
    let mut alice2 = LiveClient::boot(
        "s9-tp-alice2",
        provision,
        &provision.alice,
        1,
        &provision.alice.organization_id,
        902,
    );
    assert_honest_pins_and_attribution(provision, &mut alice1, &mut alice2);
    let (resp_at_t1, pinned_t3) =
        assert_live_concurrent_pin_bridge(provision, &mut alice1, &mut alice2);
    assert_live_fault_matrix(provision, &mut alice1, &mut alice2, resp_at_t1, pinned_t3);
}
