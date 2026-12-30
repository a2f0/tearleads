//! Protobuf-dispatched runtime tests for periodic 60-second unacknowledged
//! watermarked catch-up (`DiscoveryLaneResumption.tla`: `PollUnacknowledged`),
//! owed document-lane listing, and hung-socket startup recovery.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, request_document_lane_revalidations,
};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_proto::engine::v1::host_effect::Effect;
use tearleads_proto::engine::v1::send_web_socket_effect::Frame as WsFrame;
use tearleads_proto::engine::v1::{
    MigrateSchemaRequest, MigrateSchemaResponse, SyncDeliverHttpResponseRequest,
    SyncDeliverHttpResponseResponse, SyncHttpHeader, SyncInitRequest, SyncInitResponse,
    SyncLogoutRequest, SyncLogoutResponse, SyncOnTimerRequest, SyncOnTimerResponse,
    SyncOnWsCloseRequest, SyncOnWsCloseResponse, SyncOnWsFrameRequest, SyncOnWsFrameResponse,
    SyncOnWsOpenRequest, SyncOnWsOpenResponse, SyncRefreshRootLaneRequest,
    SyncRefreshRootLaneResponse, SyncSetOnlineRequest, SyncSetOnlineResponse,
    SyncSetSessionRequest, SyncSetSessionResponse, SyncStatus, SyncStepRequest, SyncStepResponse,
};

use super::UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS;
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort};
use crate::queries::tests_query_ops::call_ok;
use crate::session_state::WasmEngineState;
use crate::test_host::{NativeCallbackHost, call_proto};

const SYNC_SVC: &str = "tearleads.engine.v1.EngineSyncService";

struct CatchUpHarness {
    host: NativeCallbackHost,
    state: WasmEngineState,
    active_timer: Option<(u64, u64)>,
    allow_ws: bool,
    allow_ws_ack: bool,
    fail_parent_lanes: bool,
    parent_lane_queries: usize,
    document_lane_queries: Vec<String>,
    ws_ticket_requests: usize,
}

impl CatchUpHarness {
    fn new(allow_ws: bool) -> Self {
        let host = NativeCallbackHost::open_memory().unwrap();
        let mut state = WasmEngineState::new();
        let _: MigrateSchemaResponse = call_proto(
            &host,
            &mut state,
            "tearleads.engine.v1.EngineSystemService/MigrateSchema",
            &MigrateSchemaRequest {},
        )
        .unwrap();
        let _: SyncInitResponse = call_proto(
            &host,
            &mut state,
            &format!("{SYNC_SVC}/SyncInit"),
            &SyncInitRequest {
                api_origin: "https://api.example".to_owned(),
                app_kind: Some("documents".to_owned()),
                user_id: "user-1".to_owned(),
                device_id: "dev-1".to_owned(),
            },
        )
        .unwrap();
        let now_ms = host.now_ms();
        let _: SyncSetSessionResponse = call_proto(
            &host,
            &mut state,
            &format!("{SYNC_SVC}/SyncSetSession"),
            &SyncSetSessionRequest {
                user_id: "user-1".to_owned(),
                token: "tok-1".to_owned(),
                issued_at_ms: now_ms,
                login_ws_ticket: None,
            },
        )
        .unwrap();
        let (pk, sk) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
        let _ = call_ok(
            &host,
            &mut state,
            "syncInstallCredentials",
            &json!({
                "runtimePeerSeed": "seed-catchup-1",
                "author": {
                    "organizationId": "org-1",
                    "signerUserId": "user-1",
                    "signerDeviceId": "dev-1",
                    "signerPublicKeyBase64": encode_canonical_base64(&pk),
                    "signerSecretKeyBase64": encode_canonical_base64(&sk),
                },
                "callerKeys": {},
            }),
        );
        Self {
            host,
            state,
            active_timer: None,
            allow_ws,
            allow_ws_ack: true,
            fail_parent_lanes: false,
            parent_lane_queries: 0,
            document_lane_queries: Vec::new(),
            ws_ticket_requests: 0,
        }
    }

    fn seed_owed_container(&self, container_id: &str) {
        let now_iso = "2026-04-07T00:00:00.000Z";
        let mut storage = HostStoragePort::new(&self.host);
        upsert_container(
            &mut storage,
            &ContainerRecord {
                id: container_id.to_owned(),
                organization_id: "org-1".to_owned(),
                parent_id: None,
                metadata_document_id: None,
                system_slot: None,
                display_name: None,
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: true,
                local_created_at: now_iso.to_owned(),
                local_updated_at: now_iso.to_owned(),
                server_created_at: Some(now_iso.to_owned()),
                server_updated_at: Some(now_iso.to_owned()),
            },
        )
        .unwrap();
        request_document_lane_revalidations(
            &mut storage,
            &[DocumentLaneRevalidation {
                container_id: container_id.to_owned(),
                revision: "rev-1".to_owned(),
                requested_at: now_iso.to_owned(),
            }],
        )
        .unwrap();
    }

    fn wakeup_ms(&self) -> Option<u64> {
        self.state
            .sync
            .as_ref()
            .and_then(crate::sync::sync_runtime::WasmSyncRuntime::unacknowledged_catch_up_wakeup_ms)
    }

    fn record_timer(&mut self, status: &SyncStatus) {
        let now = self.host.now_ms();
        for effect in &status.effects {
            match effect.effect.as_ref() {
                Some(Effect::ScheduleTimer(t)) => {
                    self.active_timer = Some((t.timer_id, now.saturating_add(t.delay_ms)));
                }
                Some(Effect::CancelTimer(t))
                    if self.active_timer.is_some_and(|(id, _)| id == t.timer_id) =>
                {
                    self.active_timer = None;
                }
                _ => {}
            }
        }
    }

    fn call_sync<Req, Resp>(
        &mut self,
        rpc: &str,
        req: &Req,
        extract: impl FnOnce(Resp) -> Option<SyncStatus>,
    ) -> SyncStatus
    where
        Req: tearleads_proto::Message,
        Resp: tearleads_proto::Message + Default,
    {
        let resp: Resp = call_proto(
            &self.host,
            &mut self.state,
            &format!("{SYNC_SVC}/{rpc}"),
            req,
        )
        .unwrap();
        let status = extract(resp).unwrap();
        self.record_timer(&status);
        status
    }

    fn step(&mut self) -> SyncStatus {
        self.call_sync("SyncStep", &SyncStepRequest {}, |r: SyncStepResponse| {
            r.status
        })
    }

    fn fire_timer(&mut self, timer_id: u64) -> SyncStatus {
        if self.active_timer.is_some_and(|(id, _)| id == timer_id) {
            self.active_timer = None;
        }
        self.call_sync(
            "SyncOnTimer",
            &SyncOnTimerRequest { timer_id },
            |r: SyncOnTimerResponse| r.status,
        )
    }

    fn deliver_json(&mut self, request_id: u64, http_status: u32, body: &Value) -> SyncStatus {
        let req = SyncDeliverHttpResponseRequest {
            request_id,
            status: http_status,
            headers: vec![SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(body).unwrap(),
        };
        self.call_sync(
            "SyncDeliverHttpResponse",
            &req,
            |r: SyncDeliverHttpResponseResponse| r.status,
        )
    }

    fn close_ws(&mut self) -> SyncStatus {
        self.call_sync(
            "SyncOnWsClose",
            &SyncOnWsCloseRequest { code: Some(1006) },
            |r: SyncOnWsCloseResponse| r.status,
        )
    }

    fn set_online(&mut self, online: bool) -> SyncStatus {
        self.call_sync(
            "SyncSetOnline",
            &SyncSetOnlineRequest { online },
            |r: SyncSetOnlineResponse| r.status,
        )
    }

    fn refresh_root(&mut self) -> SyncStatus {
        let req = SyncRefreshRootLaneRequest {
            confirm_root_child_listing: false,
            include_active_root_child_lane: false,
            organization_id: None,
            clear_principal_policy_caches: false,
        };
        self.call_sync(
            "SyncRefreshRootLane",
            &req,
            |r: SyncRefreshRootLaneResponse| r.status,
        )
    }

    fn logout(&mut self) -> SyncStatus {
        self.call_sync(
            "SyncLogout",
            &SyncLogoutRequest {
                revoke_session: Some(false),
            },
            |r: SyncLogoutResponse| r.status,
        )
    }

    /// Drives all HTTP/WS effects until idle at the current simulated timestamp.
    fn drive(&mut self, initial: SyncStatus) {
        let mut queue = vec![initial];
        for _ in 0..80 {
            let Some(status) = queue.pop() else {
                return;
            };
            for effect in status.effects {
                match effect.effect {
                    Some(Effect::SendHttp(http)) => {
                        let path = http.url.trim_start_matches("https://api.example");
                        let body_bytes = http.body.as_deref().unwrap_or_default();
                        let (code, body) = self.answer_http(path, body_bytes);
                        queue.push(self.deliver_json(http.request_id, code, &body));
                    }
                    Some(Effect::ConnectWebSocket(_)) => {
                        let resp: SyncOnWsOpenResponse = call_proto(
                            &self.host,
                            &mut self.state,
                            &format!("{SYNC_SVC}/SyncOnWsOpen"),
                            &SyncOnWsOpenRequest {},
                        )
                        .unwrap();
                        let st = resp.status.unwrap();
                        self.record_timer(&st);
                        queue.push(st);
                    }
                    Some(Effect::SendWebSocket(ws)) => {
                        if !self.allow_ws_ack {
                            continue;
                        }
                        let Some(WsFrame::Text(text)) = ws.frame.as_ref() else {
                            continue;
                        };
                        let mut frame: Value = serde_json::from_str(text).unwrap();
                        frame["type"] = json!(format!("{}_ack", frame["type"].as_str().unwrap()));
                        frame["authorized"] = json!(true);
                        let resp: SyncOnWsFrameResponse = call_proto(
                            &self.host,
                            &mut self.state,
                            &format!("{SYNC_SVC}/SyncOnWsFrame"),
                            &SyncOnWsFrameRequest {
                                text: frame.to_string(),
                            },
                        )
                        .unwrap();
                        let st = resp.status.unwrap();
                        self.record_timer(&st);
                        queue.push(st);
                    }
                    _ => {}
                }
            }
        }
        panic!("sync driver did not settle");
    }

    fn answer_http(&mut self, path: &str, body_bytes: &[u8]) -> (u32, Value) {
        match path {
            "/auth/ws-ticket" => {
                self.ws_ticket_requests += 1;
                if self.allow_ws {
                    (200, json!({ "ticket": "ws-ok" }))
                } else {
                    (503, json!({ "error": "ws unavailable" }))
                }
            }
            "/containers/parent-lanes/query" => {
                self.parent_lane_queries += 1;
                if self.fail_parent_lanes {
                    (500, json!({ "error": "server unavailable" }))
                } else {
                    let parsed: Value = serde_json::from_slice(body_bytes).unwrap();
                    (200, nothing_listed(&parsed))
                }
            }
            "/containers/documents/query" => {
                let parsed: Value = serde_json::from_slice(body_bytes).unwrap();
                for lane in parsed["lanes"].as_array().into_iter().flatten() {
                    if let Some(cid) = lane["containerId"].as_str() {
                        self.document_lane_queries.push(cid.to_owned());
                    }
                }
                (200, nothing_listed(&parsed))
            }
            _ => (200, json!({})),
        }
    }

    /// Advances simulated time up to `target_ms`, firing every scheduled wakeup timer along the way.
    fn advance_and_drive_to(&mut self, target_ms: u64) {
        for _ in 0..80 {
            let Some((timer_id, due_ms)) = self.active_timer else {
                break;
            };
            if due_ms > target_ms {
                break;
            }
            let now = self.host.now_ms();
            if due_ms > now {
                self.host.advance_ms(due_ms - now);
            }
            let st = self.fire_timer(timer_id);
            self.drive(st);
        }
        let now = self.host.now_ms();
        if target_ms > now {
            self.host.advance_ms(target_ms - now);
        }
    }
}

#[test]
fn unacknowledged_start_arms_and_polls_every_60s_across_flapping_reconnects() {
    let mut h = CatchUpHarness::new(false);
    let t0 = h.host.now_ms();

    // First failed ws-ticket arms the 60s periodic catch-up without spawning an
    // unprompted crawl before the deadline.
    let initial = h.step();
    h.drive(initial);
    assert_eq!(h.ws_ticket_requests, 1);
    assert_eq!(h.parent_lane_queries, 0);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // Flapping ws-ticket failures over the next 59.999s must neither run an
    // early crawl nor reset the 60s catch-up deadline.
    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS - 1);
    assert!(
        h.ws_ticket_requests >= 5,
        "expected repeated ws reconnect attempts, got {}",
        h.ws_ticket_requests
    );
    assert_eq!(h.parent_lane_queries, 0);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );
    assert_eq!(
        h.active_timer.map(|(_, due)| due),
        Some(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // At exactly +60s, the periodic catch-up fires a watermarked root crawl
    // and schedules the next catch-up at +120s.
    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, 1);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // A second 60s interval triggers a second periodic crawl.
    h.advance_and_drive_to(t0 + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, 2);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + 3 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );
}

#[test]
fn acknowledged_ws_cancels_catch_up_and_disconnect_rearms_60s_timer() {
    let mut h = CatchUpHarness::new(true);
    let initial = h.step();
    h.drive(initial);
    let crawls_after_ack = h.parent_lane_queries;
    assert_eq!(h.wakeup_ms(), None);

    // While acknowledged, advancing 120s must not schedule or fire catch-up crawls.
    let t_ack = h.host.now_ms();
    h.advance_and_drive_to(t_ack + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, crawls_after_ack);
    assert_eq!(h.wakeup_ms(), None);

    // Drop the connection and block reconnects: 60s catch-up arms immediately
    // without forcing a crawl before 60s.
    h.allow_ws = false;
    let t_drop = h.host.now_ms();
    let closed = h.close_ws();
    h.drive(closed);
    assert_eq!(h.parent_lane_queries, crawls_after_ack);
    assert_eq!(
        h.wakeup_ms(),
        Some(t_drop + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    h.advance_and_drive_to(t_drop + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS - 1);
    assert_eq!(h.parent_lane_queries, crawls_after_ack);

    h.advance_and_drive_to(t_drop + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, crawls_after_ack + 1);
    assert_eq!(
        h.wakeup_ms(),
        Some(t_drop + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // Re-acknowledging WS cancels the armed catch-up timer.
    h.allow_ws = true;
    let t_reopen = h.host.now_ms();
    h.advance_and_drive_to(t_reopen + 35_000);
    assert_eq!(h.wakeup_ms(), None);
}

#[test]
fn external_root_refresh_resets_60s_interval_without_double_polling() {
    let mut h = CatchUpHarness::new(false);
    let t0 = h.host.now_ms();
    let initial = h.step();
    h.drive(initial);
    assert_eq!(h.parent_lane_queries, 0);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // At +40s, run an explicit root refresh: the +60s timer must be canceled
    // while the refresh is in flight and rescheduled for +100s once it settles.
    h.advance_and_drive_to(t0 + 40_000);
    let refreshed = h.refresh_root();
    assert_eq!(h.wakeup_ms(), None);
    h.drive(refreshed);
    assert_eq!(h.parent_lane_queries, 1);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + 40_000 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // Crossing the old +60s mark must NOT fire a duplicate catch-up crawl.
    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, 1);

    h.advance_and_drive_to(t0 + 40_000 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, 2);
}

#[test]
fn offline_cancels_timer_online_rearms_and_logout_stops_catch_up() {
    let mut h = CatchUpHarness::new(false);
    let initial = h.step();
    h.drive(initial);
    assert!(h.wakeup_ms().is_some());

    let offline = h.set_online(false);
    h.drive(offline);
    assert_eq!(h.wakeup_ms(), None);
    let crawls_offline = h.parent_lane_queries;
    let t_off = h.host.now_ms();
    h.advance_and_drive_to(t_off + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, crawls_offline);
    assert_eq!(h.wakeup_ms(), None);

    let t_on = h.host.now_ms();
    let online = h.set_online(true);
    h.drive(online);
    assert_eq!(
        h.wakeup_ms(),
        Some(t_on + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    let logged_out = h.logout();
    h.drive(logged_out);
    assert_eq!(h.wakeup_ms(), None);
}

#[test]
fn ws_close_before_ack_starts_catch_up_and_401_renewal_pauses_then_resumes() {
    let mut h = CatchUpHarness::new(true);
    let t0 = h.host.now_ms();
    // Issue ws-ticket -> 200 -> open WS -> close BEFORE known_containers_ack!
    let step = h.step();
    let ticket_id = step
        .effects
        .iter()
        .find_map(|fx| match fx.effect.as_ref() {
            Some(Effect::SendHttp(http)) => Some(http.request_id),
            _ => None,
        })
        .expect("ws-ticket request");
    let connected = h.deliver_json(ticket_id, 200, &json!({ "ticket": "ws-unacked" }));
    assert!(
        connected
            .effects
            .iter()
            .any(|fx| matches!(fx.effect.as_ref(), Some(Effect::ConnectWebSocket(_))))
    );
    h.allow_ws = false;
    let closed = h.close_ws();
    assert_eq!(h.parent_lane_queries, 0);
    // The unacknowledged close arms the 60s periodic catch-up timer.
    h.drive(closed);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // A 401 session_refresh_required pauses sync and cancels the 60s catch-up timer.
    h.host.advance_ms(1_000);
    let expired_step = h.step();
    let next_ticket_id = expired_step
        .effects
        .iter()
        .find_map(|fx| match fx.effect.as_ref() {
            Some(Effect::SendHttp(http)) => Some(http.request_id),
            _ => None,
        })
        .expect("ws-ticket reconnect request");
    let _ = h.deliver_json(
        next_ticket_id,
        401,
        &json!({ "code": "session_refresh_required", "error": "expired" }),
    );
    assert_eq!(h.wakeup_ms(), None);

    // Installing a fresh session token resumes sync and re-arms the 60s catch-up timer.
    let t_renew = h.host.now_ms();
    let _: SyncSetSessionResponse = call_proto(
        &h.host,
        &mut h.state,
        &format!("{SYNC_SVC}/SyncSetSession"),
        &SyncSetSessionRequest {
            user_id: "user-1".to_owned(),
            token: "tok-2".to_owned(),
            issued_at_ms: t_renew,
            login_ws_ticket: None,
        },
    )
    .unwrap();
    let resumed = h.step();
    h.drive(resumed);
    assert_eq!(
        h.wakeup_ms(),
        Some(t_renew + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );
}

#[test]
fn hung_first_ws_without_ack_releases_deferred_discovery_and_polls_owed_lanes_at_60s() {
    let mut h = CatchUpHarness::new(true);
    h.allow_ws_ack = false;
    h.seed_owed_container("ctr-hung-owed");
    let t0 = h.host.now_ms();

    // First socket opens and sends `known_containers`, but the server never sends
    // `known_containers_ack`. Deferred discovery stays held while waiting for ack,
    // yet the 60s catch-up deadline is armed so the session cannot stall forever.
    let initial = h.step();
    h.drive(initial);
    assert!(
        h.state
            .sync
            .as_ref()
            .unwrap()
            .pending_ack_discovery_recovery
    );
    assert_eq!(h.parent_lane_queries, 0);
    assert_eq!(h.document_lane_queries, Vec::<String>::new());
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS - 1);
    assert!(
        h.state
            .sync
            .as_ref()
            .unwrap()
            .pending_ack_discovery_recovery
    );
    assert_eq!(h.parent_lane_queries, 0);
    assert_eq!(h.document_lane_queries, Vec::<String>::new());

    // At +60s, catch-up fires, releases deferred discovery, crawls the root
    // parent lane, and lists the owed container document lane.
    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert!(
        !h.state
            .sync
            .as_ref()
            .unwrap()
            .pending_ack_discovery_recovery
    );
    assert_eq!(h.parent_lane_queries, 1);
    assert!(
        h.document_lane_queries
            .iter()
            .any(|cid| cid == "ctr-hung-owed"),
        "expected owed container document lane to be listed, got {:?}",
        h.document_lane_queries
    );
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );
}

#[test]
fn periodic_60s_sweep_lists_owed_document_lane_after_initial_recovery() {
    let mut h = CatchUpHarness::new(false);
    let t0 = h.host.now_ms();
    let initial = h.step();
    h.drive(initial);
    assert!(
        !h.state
            .sync
            .as_ref()
            .unwrap()
            .pending_ack_discovery_recovery
    );
    assert_eq!(h.document_lane_queries, Vec::<String>::new());

    // Seed a durable owed document lane AFTER startup recovery already ran; the
    // 60s periodic sweep must enqueue and list it via `enqueue_owed_document_lanes`.
    h.seed_owed_container("ctr-periodic-owed");
    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, 1);
    assert!(
        h.document_lane_queries
            .iter()
            .any(|cid| cid == "ctr-periodic-owed"),
        "expected periodic sweep to list owed lane, got {:?}",
        h.document_lane_queries
    );
}

#[test]
fn non_200_offline_parked_and_batch_build_error_all_rearm_catch_up() {
    // 1. A failed periodic crawl (HTTP 500) settles and re-arms at +60s.
    let mut h = CatchUpHarness::new(false);
    let t0 = h.host.now_ms();
    let initial = h.step();
    h.drive(initial);
    h.fail_parent_lanes = true;
    h.advance_and_drive_to(t0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS);
    assert_eq!(h.parent_lane_queries, 1);
    assert_eq!(
        h.wakeup_ms(),
        Some(t0 + 2 * UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // 2. Going offline mid-sweep (while parent-lanes/query is in flight), then
    // back online, settles the interrupted crawl and re-arms at +60s.
    h.fail_parent_lanes = false;
    let mut h_off = CatchUpHarness::new(false);
    let t_off0 = h_off.host.now_ms();
    let init_off = h_off.step();
    h_off.drive(init_off);
    h_off.advance_and_drive_to(t_off0 + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS - 1);
    h_off.host.advance_ms(1);
    let (timer_id, _) = h_off.active_timer.expect("60s timer armed");
    let mid_sweep = h_off.fire_timer(timer_id);
    assert!(
        mid_sweep.effects.iter().any(|fx| matches!(
            fx.effect.as_ref(),
            Some(Effect::SendHttp(http)) if http.url.ends_with("/containers/parent-lanes/query")
        )),
        "expected in-flight root crawl"
    );
    assert_eq!(h_off.wakeup_ms(), None);
    let _ = h_off.set_online(false);
    assert_eq!(h_off.wakeup_ms(), None);
    let t_back = h_off.host.now_ms();
    let back = h_off.set_online(true);
    h_off.drive(back);
    assert_eq!(
        h_off.wakeup_ms(),
        Some(t_back + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    // 3. Unadmitted root crawl (pauses unreadable) and mid-batch build errors
    // both settle AwaitingCrawl and avoid failing already-settled paused lanes.
    let rt = h_off.state.sync.as_mut().unwrap();
    let now = h_off.host.now_ms();
    rt.unacknowledged_catch_up.phase = super::CatchUpPhase::AwaitingCrawl { run_id: 77 };
    rt.on_parent_lane_not_admitted(None, now);
    assert_eq!(
        rt.unacknowledged_catch_up_wakeup_ms(),
        Some(now + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );

    rt.engine
        .request_container_crawl(Some("ctr-prim".to_owned()));
    rt.engine
        .request_container_crawl(Some("ctr-paused".to_owned()));
    rt.engine.request_container_crawl(None);
    let admitted = rt
        .engine
        .scheduler_mut()
        .admit_ready_container_parents(now, 3);
    assert_eq!(admitted.len(), 3);
    let batch: Vec<_> = admitted
        .into_iter()
        .map(|lane| {
            let pid = match &lane.kind {
                tearleads_engine::sync::coordinator::SyncLaneKind::ContainerParent {
                    parent_id,
                } => parent_id.clone(),
                other => panic!("unexpected lane {other:?}"),
            };
            (lane, pid)
        })
        .collect();
    // Mark index 1 (paused extra) as already settled via bit 1; index 2 ("root") stays unsettled.
    let paused_key = batch[1].0.key.clone();
    rt.engine.settle_lane(&batch[1].0.key, batch[1].0.token);
    rt.unacknowledged_catch_up.phase = super::CatchUpPhase::AwaitingCrawl { run_id: 88 };
    rt.on_unbuilt_parent_batch_failed(
        &batch,
        1_u32 << 1,
        now,
        &("repo_error", "simulated sqlite error".to_owned()),
    );
    assert_eq!(
        rt.unacknowledged_catch_up_wakeup_ms(),
        Some(now + UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS)
    );
    assert!(
        rt.engine.lane_errors().all(|(k, _)| k != paused_key),
        "already-settled paused lane must not record a false lane failure"
    );
    assert!(
        rt.engine.lane_errors().any(|(k, _)| k == batch[2].0.key),
        "unsettled extra lane must be failed and released"
    );
}
