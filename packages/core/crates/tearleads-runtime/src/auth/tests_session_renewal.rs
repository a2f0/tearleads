#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::subsystems::containers::TreeCatchUpStatus;

use crate::auth::tests_remote_auth_ops::{
    deliver_json, enroll_signing_device, first_http, sync_step_json,
};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, parse_taken_workflow_data, require_send_http_effect, sync_on_timer_proto,
    take_remote_result_proto,
};

const OLD_TOKEN: &str = "old-session-token-0123456789abcdef";
const NEW_TOKEN: &str = "new-session-token-0123456789abcdef";

struct Sync {
    host: NativeCallbackHost,
    state: WasmEngineState,
}

impl Sync {
    fn open(enrolled: bool, session_extra: &Value) -> Self {
        let host = NativeCallbackHost::open_memory().unwrap();
        let mut sync = Self {
            host,
            state: WasmEngineState::new(),
        };
        crate::test_host::migrate_schema_proto(&sync.host, &mut sync.state);
        if enrolled {
            enroll_signing_device(&sync.host, "dev-1");
        }
        let _ = crate::test_host::sync_init_origin_proto(
            &sync.host,
            &mut sync.state,
            "https://api.example",
            None,
            "u-1",
            "dev-1",
        );
        let _ = sync.set_session(OLD_TOKEN, session_extra);
        sync
    }

    fn sync_step(&mut self) -> Value {
        sync_step_json(&self.host, &mut self.state)
    }

    fn set_session(
        &mut self,
        token: &str,
        extra: &Value,
    ) -> tearleads_proto::engine::v1::SyncStatus {
        let ticket =
            extra
                .get("loginWsTicket")
                .map(|obj| tearleads_proto::engine::v1::SyncLoginWsTicket {
                    ticket: obj["ticket"].as_str().unwrap().to_owned(),
                    issued_at_ms: obj["issuedAtMs"].as_u64().unwrap(),
                });
        let req = tearleads_proto::engine::v1::SyncSetSessionRequest {
            user_id: "u-1".to_owned(),
            token: token.to_owned(),
            issued_at_ms: 1,
            login_ws_ticket: ticket,
        };
        crate::test_host::sync_set_session_req_proto(&self.host, &mut self.state, &req)
    }

    fn deliver(&mut self, request_id: u64, status: u16, body: &Value) -> Value {
        deliver_json(&self.host, &mut self.state, request_id, status, body)
    }

    fn expire(&mut self, request_id: u64) -> Value {
        self.deliver(
            request_id,
            401,
            &json!({ "error": "Session expired", "code": "session_refresh_required" }),
        )
    }

    /// Starts sync and has the server refuse its first request (the ws ticket).
    fn refuse_first_request(&mut self) -> Value {
        let step = self.sync_step();
        let (request_id, _, url, _) = first_http(&step);
        assert!(url.ends_with("/auth/ws-ticket"), "{url}");
        self.expire(request_id)
    }

    /// Answers the challenge and returns the `/auth/verify` request.
    fn answer_challenge_id(&mut self, request_id: u64, url: &str) -> (u64, Value) {
        assert!(url.ends_with("/auth/challenge"), "{url}");
        let verify = self.deliver(request_id, 200, &json!({ "challenge": "a".repeat(64) }));
        let (request_id, _, url, body) = first_http(&verify);
        assert!(url.ends_with("/auth/verify"), "{url}");
        (request_id, body)
    }

    fn answer_challenge(&mut self, challenge: &Value) -> (u64, Value) {
        let (request_id, _, url, _) = first_http(challenge);
        self.answer_challenge_id(request_id, &url)
    }

    /// Completes a renewal, including the revocation of the replaced token.
    fn finish_renewal_from_challenge(&mut self, request_id: u64, url: &str) -> Value {
        let (verify_id, _) = self.answer_challenge_id(request_id, url);
        let revoke = self.deliver(
            verify_id,
            200,
            &json!({ "authenticated": true, "userId": "u-1", "token": NEW_TOKEN }),
        );
        let (revoke_id, _, url, _) = first_http(&revoke);
        assert!(url.ends_with("/auth/logout"), "{url}");
        self.expire(revoke_id)
    }

    fn finish_renewal(&mut self, challenge: &Value) -> Value {
        let (request_id, _, url, _) = first_http(challenge);
        self.finish_renewal_from_challenge(request_id, &url)
    }

    fn login_with_trusted_device(&mut self) -> Value {
        let mut req = crate::test_host::auth_op_req(
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Login,
        );
        req.claim_token = Some("claim-nonce-0123456789".to_owned());
        req.user_id = Some("u-1".to_owned());
        req.two_factor_device_token = Some("trusted-device-1".to_owned());
        let status = crate::test_host::remote_auth_proto(&self.host, &mut self.state, &req);
        crate::test_host::proto_status_to_test_json(&status)
    }

    fn claim(
        &mut self,
        workflow_id: &Value,
        token: &str,
    ) -> tearleads_proto::engine::v1::TakeRemoteWorkflowResultResponse {
        take_remote_result_proto(
            &self.host,
            &mut self.state,
            workflow_id.as_u64().expect("workflowId u64"),
            token,
        )
    }
}

fn effect<'a>(status: &'a Value, kind: &str) -> Option<&'a Value> {
    status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == kind)
}

fn bearer(status: &Value) -> String {
    let http = effect(status, "sendHttp").expect("sendHttp effect");
    http["headers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["name"] == "Authorization")
        .and_then(|h| h["value"].as_str())
        .unwrap_or_default()
        .to_owned()
}

#[test]
fn expired_session_is_renewed_and_handed_to_every_host_that_held_it() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    assert_eq!(challenge["sessionStanding"], "renewing");
    assert!(challenge["renewedSessionWorkflowId"].is_null());

    let done = sync.finish_renewal(&challenge);
    let workflow_id = done["renewedSessionWorkflowId"].clone();
    assert!(workflow_id.is_u64(), "{done}");
    assert!(done["lastWorkflowResult"].is_null());
    // Expiry is not a sync error the user should see.
    for status in [&challenge, &done] {
        assert!(status["primaryAttention"].is_null(), "{status}");
        assert_eq!(status["lastLaneErrors"], json!({}));
    }
    assert_eq!(bearer(&done), format!("Bearer {NEW_TOKEN}"));

    // Two tabs share this engine; both held the replaced token.
    for _ in 0..2 {
        let claimed = sync.claim(&workflow_id, OLD_TOKEN);
        assert_eq!(parse_taken_workflow_data(&claimed)["token"], NEW_TOKEN);
    }
    let stranger = sync.claim(&workflow_id, "some-other-token-0123456789");
    assert!(!stranger.found);
}

#[test]
fn interrupted_crawl_runs_again_after_the_renewal() {
    let mut sync = Sync::open(
        true,
        &json!({ "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 } }),
    );
    let _ = crate::test_host::sync_request_crawl_proto(&sync.host, &mut sync.state, None, None);
    let crawl = sync.sync_step();
    let (crawl_id, _, crawl_url, _) = first_http(&crawl);
    let challenge = sync.expire(crawl_id);
    assert!(challenge["primaryAttention"].is_null(), "{challenge}");

    let resumed = sync.finish_renewal(&challenge);
    assert_eq!(first_http(&resumed).2, crawl_url);
    assert_eq!(bearer(&resumed), format!("Bearer {NEW_TOKEN}"));
}

#[test]
fn reconnect_catch_up_settles_after_an_interrupted_crawl() {
    let mut sync = Sync::open(
        true,
        &json!({ "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 } }),
    );
    let empty_root = json!({ "results": [{
        "laneId": "root",
        "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
    }] });
    let _ = crate::test_host::sync_request_crawl_proto(&sync.host, &mut sync.state, None, None);
    let first = sync.sync_step();
    let _ = crate::test_host::sync_on_ws_open_proto(&sync.host, &mut sync.state);
    let declared = sync.deliver(first_http(&first).0, 200, &empty_root);
    let frame = effect(&declared, "sendWebSocket").expect("known_containers");
    let frame: Value = serde_json::from_str(frame["text"].as_str().unwrap()).unwrap();
    let ack = json!({
        "type": "known_containers_ack",
        "declarationId": frame["declarationId"],
        "containerIds": [],
    });
    let memberships =
        crate::test_host::sync_on_ws_frame_proto(&sync.host, &mut sync.state, &ack.to_string());
    let no_memberships = json!({ "memberships": [], "revision": "rev-0" });
    let mem_id = crate::test_host::find_send_http_effect(&memberships)
        .expect("memberships request")
        .request_id;
    let catch_up = sync.deliver(mem_id, 200, &no_memberships);
    let (catch_up_id, _, crawl_url, _) = first_http(&catch_up);
    assert!(crawl_url.ends_with("/containers/parent-lanes/query"));

    let challenge = sync.expire(catch_up_id);
    let resumed = sync.finish_renewal(&challenge);
    assert_eq!(first_http(&resumed).2, crawl_url);
    sync.deliver(first_http(&resumed).0, 200, &empty_root);
    let runtime = sync.state.sync.as_ref().unwrap();
    assert_eq!(
        runtime.engine.realtime().tree_catch_up_status(),
        TreeCatchUpStatus::Complete
    );
}

#[test]
fn logout_during_a_renewal_reports_no_cancelled_workflow() {
    let mut sync = Sync::open(true, &json!({}));
    sync.refuse_first_request();
    let logged_out =
        crate::test_host::sync_logout_with_revoke_proto(&sync.host, &mut sync.state, Some(false));
    assert!(logged_out.last_workflow_result.is_none(), "{logged_out:?}");
}

#[test]
fn logout_refused_for_an_expired_session_renews_nothing() {
    let mut sync = Sync::open(true, &json!({}));
    let logout =
        crate::test_host::sync_logout_with_revoke_proto(&sync.host, &mut sync.state, Some(true));
    let req = crate::test_host::find_send_http_effect(&logout).expect("logout request");
    assert!(req.url.ends_with("/auth/logout"), "{}", req.url);
    let done = sync.expire(req.request_id);
    assert_eq!(done["sessionStanding"], "usable", "{done}");
}

#[test]
fn replaced_token_cannot_be_put_back_but_a_new_sign_in_can() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let done = sync.finish_renewal(&challenge);
    let workflow_id = done["renewedSessionWorkflowId"].clone();
    let workflow_id_u64 = workflow_id.as_u64();
    let (ticket_id, _, _, _) = first_http(&done);

    let stale = sync.set_session(OLD_TOKEN, &json!({}));
    assert_eq!(stale.renewed_session_workflow_id, workflow_id_u64);
    let adopted = sync.set_session(NEW_TOKEN, &json!({}));
    assert_eq!(adopted.renewed_session_workflow_id, workflow_id_u64);

    let other = sync.set_session("third-session-token-0123456789", &json!({}));
    assert_eq!(other.renewed_session_workflow_id, None);
    assert!(!sync.claim(&workflow_id, OLD_TOKEN).found);

    // A late refusal of the earlier session says nothing about this one.
    let late = sync.expire(ticket_id);
    assert_eq!(late["sessionStanding"], "usable");
    assert!(
        !late.to_string().contains("/auth/challenge"),
        "renewed a session that was not refused: {late}"
    );
}

#[test]
fn replaced_token_stays_out_while_its_successor_is_renewed() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let done = sync.finish_renewal(&challenge);
    let (ticket_id, _, _, _) = first_http(&done);
    assert_eq!(sync.expire(ticket_id)["sessionStanding"], "renewing");

    // A lagging tab puts back the token that was refused first.
    let lagging = sync.set_session(OLD_TOKEN, &json!({}));
    assert_eq!(
        lagging.session_standing(),
        tearleads_proto::engine::v1::SessionStanding::Renewing,
        "{lagging:?}"
    );
}

#[test]
fn temporary_failure_retries_after_backoff_without_other_requests() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let (challenge_id, _, _, _) = first_http(&challenge);
    let failed = sync.deliver(challenge_id, 503, &json!({ "error": "unavailable" }));
    assert!(effect(&failed, "sendHttp").is_none(), "{failed}");
    let timer = effect(&failed, "scheduleTimer").expect("retry timer");
    assert_eq!(timer["delayMs"], 2_000);
    assert!(effect(&sync.sync_step(), "sendHttp").is_none());

    let timer_id = timer["timerId"].as_u64().expect("retry timerId");
    sync.host.advance_ms(2_000);
    let retry = sync_on_timer_proto(&sync.host, &mut sync.state, timer_id);
    let http = require_send_http_effect(&retry);
    let done = sync.finish_renewal_from_challenge(http.request_id, &http.url);
    assert!(done["renewedSessionWorkflowId"].is_u64());
}

#[test]
fn only_a_missing_answer_is_retried_without_limit() {
    for (rejected, standing) in [(false, "renewing"), (true, "sign_in_required")] {
        let mut sync = Sync::open(true, &json!({}));
        let mut status = sync.refuse_first_request();
        for _ in 0..4 {
            if effect(&status, "sendHttp").is_none() {
                break;
            }
            let (request_id, _, _, _) = first_http(&status);
            let _ = crate::test_host::sync_deliver_http_error_req_proto(
                &sync.host,
                &mut sync.state,
                &tearleads_proto::engine::v1::SyncDeliverHttpErrorRequest {
                    request_id,
                    message: "failed".to_owned(),
                    response_rejected: rejected,
                },
            );
            sync.host.advance_ms(60_000);
            status = sync.sync_step();
        }
        assert_eq!(status["sessionStanding"], standing, "{status}");
    }
}

#[test]
fn refusals_the_engine_cannot_fix_ask_the_host_to_sign_in() {
    for (status, body) in [
        (
            401,
            json!({ "error": "Code", "code": "two_factor_required" }),
        ),
        (404, json!({ "error": "Unknown fingerprint" })),
    ] {
        let mut sync = Sync::open(true, &json!({}));
        let challenge = sync.refuse_first_request();
        let (verify_id, _) = sync.answer_challenge(&challenge);
        let refused = sync.deliver(verify_id, status, &body);
        assert_eq!(refused["sessionStanding"], "sign_in_required", "{refused}");
        assert!(effect(&refused, "sendHttp").is_none());
        assert!(effect(&refused, "scheduleTimer").is_none());
        assert!(effect(&sync.sync_step(), "sendHttp").is_none());

        let signed_in = sync.set_session(NEW_TOKEN, &json!({}));
        assert_eq!(
            signed_in.session_standing(),
            tearleads_proto::engine::v1::SessionStanding::Usable
        );
        assert_eq!(bearer(&sync.sync_step()), format!("Bearer {NEW_TOKEN}"));
    }

    let mut unenrolled = Sync::open(false, &json!({}));
    let refused = unenrolled.refuse_first_request();
    assert_eq!(refused["sessionStanding"], "sign_in_required");
    assert!(effect(&refused, "sendHttp").is_none());
}

#[test]
fn a_refresh_is_not_in_progress_while_only_a_sign_in_can_end_it() {
    let refresh = |sync: &mut Sync| {
        let req = crate::test_host::sync_refresh_root_req(false, None);
        let status =
            crate::test_host::sync_refresh_root_lane_proto(&sync.host, &mut sync.state, &req);
        crate::test_host::proto_status_to_test_json(&status)
    };
    let mut sync = Sync::open(true, &json!({}));
    let begun = refresh(&mut sync);
    assert_eq!(begun["rootRefreshInProgress"], true, "{begun}");

    // The engine renews the session by itself and goes on, so this is still one.
    let (request_id, _, _, _) = first_http(&begun);
    let challenge = sync.expire(request_id);
    assert_eq!(challenge["sessionStanding"], "renewing", "{challenge}");
    assert_eq!(challenge["rootRefreshInProgress"], true, "{challenge}");

    // The server does not know this device any more.
    let (verify_id, _) = sync.answer_challenge(&challenge);
    let refused = sync.deliver(verify_id, 404, &json!({ "error": "Unknown fingerprint" }));
    assert_eq!(refused["sessionStanding"], "sign_in_required", "{refused}");
    assert_eq!(refused["rootRefreshInProgress"], false, "{refused}");
    assert_eq!(refresh(&mut sync)["rootRefreshInProgress"], false);

    // What was asked for is still done once somebody signs in.
    let signed_in = sync.set_session(NEW_TOKEN, &json!({}));
    assert!(signed_in.root_refresh_in_progress);
    assert_eq!(signed_in.root_listing_confirmed_generation, 0);
    let ticket = sync.sync_step();
    let (ticket_id, _, url, _) = first_http(&ticket);
    assert!(url.ends_with("/auth/ws-ticket"), "{url}");
    let listing = sync.deliver(ticket_id, 503, &json!({ "error": "later" }));
    let (listing_id, _, url, body) = first_http(&listing);
    assert_eq!(body["lanes"][0]["laneId"], "root", "{url} {body}");
    let page = json!({ "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null });
    let answer = json!({ "results": [{ "laneId": "root", "page": page }] });
    let status = sync.deliver(listing_id, 200, &answer);
    assert_eq!(status["rootRefreshInProgress"], false, "{status}");
    assert_eq!(status["rootListingConfirmedGeneration"], 1, "{status}");
}

#[test]
fn renewal_presents_the_trusted_device_token() {
    let mut sync = Sync::open(true, &json!({}));
    let login = sync.login_with_trusted_device();
    let signed_in = sync.finish_renewal(&login);
    let (ticket_id, _, _, _) = first_http(&signed_in);
    let challenge = sync.expire(ticket_id);
    let (_, verify) = sync.answer_challenge(&challenge);
    assert_eq!(verify["twoFactorDeviceToken"], "trusted-device-1");
}

#[test]
fn sign_in_and_offline_during_a_renewal_supersede_it() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let (challenge_id, _, _, _) = first_http(&challenge);
    sync.set_session(NEW_TOKEN, &json!({}));
    let late = sync.deliver(challenge_id, 200, &json!({ "challenge": "a".repeat(64) }));
    assert!(!late.to_string().contains("/auth/verify"), "{late}");

    let mut sync = Sync::open(true, &json!({}));
    sync.refuse_first_request();
    let offline = crate::test_host::sync_set_online_proto(&sync.host, &mut sync.state, false);
    assert_eq!(offline.last_workflow_result, None, "{offline:?}");
    let online = crate::test_host::sync_set_online_proto(&sync.host, &mut sync.state, true);
    let http = require_send_http_effect(&online);
    let done = sync.finish_renewal_from_challenge(http.request_id, &http.url);
    assert!(done["renewedSessionWorkflowId"].is_u64());
}

#[test]
fn user_workflows_wait_for_a_due_renewal_but_logout_does_not() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let (challenge_id, _, _, _) = first_http(&challenge);
    sync.deliver(challenge_id, 503, &json!({ "error": "unavailable" }));

    let blocked = [
        crate::test_host::remote_auth_res_proto(
            &sync.host,
            &mut sync.state,
            &crate::test_host::auth_op_req(
                tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListSessions,
            ),
        )
        .unwrap_err(),
        crate::test_host::remote_org_res_proto(
            &sync.host,
            &mut sync.state,
            &crate::test_host::org_op_req(
                tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::ListUserOrganizations,
            ),
        )
        .unwrap_err(),
    ];
    for err in &blocked {
        crate::test_host::assert_proto_err_tag(
            err,
            tearleads_proto::v1::ErrorCode::InvalidArgument,
            "sync_http_busy",
        );
    }
    let logout = crate::test_host::auth_op_proto(
        &sync.host,
        &mut sync.state,
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Logout,
    );
    assert!(
        require_send_http_effect(&logout)
            .url
            .ends_with("/auth/logout")
    );
}

#[test]
fn server_closes_reconnect_instead_of_waiting_for_a_new_session() {
    for code in [1008, 1013] {
        let mut sync = Sync::open(
            true,
            &json!({ "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 } }),
        );
        let step = sync.sync_step();
        assert!(effect(&step, "connectWebSocket").is_some(), "{step}");
        let _ = crate::test_host::sync_on_ws_open_proto(&sync.host, &mut sync.state);
        let _ = crate::test_host::sync_on_ws_close_proto(&sync.host, &mut sync.state, Some(code));
        sync.host.advance_ms(1_000);
        let mut step = sync.sync_step();
        // Lanes may already hold the single request slot; let them finish.
        for _ in 0..8 {
            if step.to_string().contains("/auth/ws-ticket") {
                break;
            }
            let Some(http) = effect(&step, "sendHttp") else {
                break;
            };
            let request_id = http["requestId"].as_u64().unwrap();
            step = sync.deliver(request_id, 500, &json!({ "error": "x" }));
        }
        assert!(step.to_string().contains("/auth/ws-ticket"), "{step}");
    }
}

#[test]
fn first_sign_in_keeps_the_trusted_device_for_the_engine_that_follows() {
    let mut sync = Sync::open(true, &json!({}));
    let init = |sync: &mut Sync, user_id: &str| {
        let _ = crate::test_host::sync_init_origin_proto(
            &sync.host,
            &mut sync.state,
            "https://api.example",
            None,
            user_id,
            "dev-1",
        );
    };
    init(&mut sync, "pre-auth-user");
    let login = sync.login_with_trusted_device();
    let (verify_id, _) = sync.answer_challenge(&login);
    sync.deliver(
        verify_id,
        200,
        &json!({ "authenticated": true, "userId": "u-1", "token": OLD_TOKEN }),
    );

    init(&mut sync, "u-1");
    sync.set_session(OLD_TOKEN, &json!({}));
    let challenge = sync.refuse_first_request();
    let (_, verify) = sync.answer_challenge(&challenge);
    assert_eq!(verify["twoFactorDeviceToken"], "trusted-device-1");

    init(&mut sync, "u-2");
    let renewal = &sync.state.sync.as_ref().unwrap().session_renewal;
    assert!(renewal.trusted_device_for("u-1").is_none());
}
