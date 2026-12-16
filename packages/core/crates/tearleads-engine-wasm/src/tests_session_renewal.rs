#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::subsystems::containers::TreeCatchUpStatus;
use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::http::SessionContext;

use crate::commands_remote_auth_scratch::AuthSessionTransition;
use crate::session_renewal::{
    CompletedRenewal, RenewalFailure, SessionEvent, SessionStanding, transition_session_standing,
};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{
    call_ok, call_raw, deliver_json, enroll_signing_device, first_http,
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
        sync.call("migrateSchema", &json!({}));
        if enrolled {
            enroll_signing_device(&sync.host, "dev-1");
        }
        sync.call(
            "syncInit",
            &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" }),
        );
        sync.set_session(OLD_TOKEN, session_extra);
        sync
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn set_session(&mut self, token: &str, extra: &Value) -> Value {
        let mut params = json!({ "userId": "u-1", "token": token, "issuedAtMs": 1 });
        for (key, value) in extra.as_object().unwrap() {
            params[key] = value.clone();
        }
        self.call("syncSetSession", &params)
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
        let step = self.call("syncStep", &json!({}));
        let (request_id, _, url, _) = first_http(&step);
        assert!(url.ends_with("/auth/ws-ticket"), "{url}");
        self.expire(request_id)
    }

    /// Answers the challenge and returns the `/auth/verify` request.
    fn answer_challenge(&mut self, challenge: &Value) -> (u64, Value) {
        let (request_id, _, url, _) = first_http(challenge);
        assert!(url.ends_with("/auth/challenge"), "{url}");
        let verify = self.deliver(request_id, 200, &json!({ "challenge": "a".repeat(64) }));
        let (request_id, _, url, body) = first_http(&verify);
        assert!(url.ends_with("/auth/verify"), "{url}");
        (request_id, body)
    }

    /// Completes a renewal, including the revocation of the replaced token.
    fn finish_renewal(&mut self, challenge: &Value) -> Value {
        let (verify_id, _) = self.answer_challenge(challenge);
        let revoke = self.deliver(
            verify_id,
            200,
            &json!({ "authenticated": true, "userId": "u-1", "token": NEW_TOKEN }),
        );
        let (revoke_id, _, url, _) = first_http(&revoke);
        assert!(url.ends_with("/auth/logout"), "{url}");
        self.expire(revoke_id)
    }

    fn claim(&mut self, workflow_id: &Value, token: &str) -> Value {
        self.call(
            "takeRemoteWorkflowResult",
            &json!({ "workflowId": workflow_id, "claimToken": token }),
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
        assert_eq!(claimed["data"]["token"], NEW_TOKEN);
    }
    let stranger = sync.claim(&workflow_id, "some-other-token-0123456789");
    assert_eq!(stranger["found"], false);
}

#[test]
fn interrupted_crawl_runs_again_after_the_renewal() {
    let mut sync = Sync::open(
        true,
        &json!({ "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 } }),
    );
    sync.call("syncRequestCrawl", &json!({}));
    let crawl = sync.call("syncStep", &json!({}));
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
    sync.call("syncRequestCrawl", &json!({}));
    let first = sync.call("syncStep", &json!({}));
    sync.call("syncOnWsOpen", &json!({}));
    let declared = sync.deliver(first_http(&first).0, 200, &empty_root);
    let frame = effect(&declared, "sendWebSocket").expect("known_containers");
    let frame: Value = serde_json::from_str(frame["text"].as_str().unwrap()).unwrap();
    let ack = json!({
        "type": "known_containers_ack",
        "declarationId": frame["declarationId"],
        "containerIds": [],
    });
    let memberships = sync.call("syncOnWsFrame", &json!({ "text": ack.to_string() }));
    let no_memberships = json!({ "memberships": [] });
    let catch_up = sync.deliver(first_http(&memberships).0, 200, &no_memberships);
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
    let logged_out = sync.call("syncLogout", &json!({ "revokeSession": false }));
    assert!(logged_out["lastWorkflowResult"].is_null(), "{logged_out}");
}

#[test]
fn replaced_token_cannot_be_put_back_but_a_new_sign_in_can() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let done = sync.finish_renewal(&challenge);
    let workflow_id = done["renewedSessionWorkflowId"].clone();
    let (ticket_id, _, _, _) = first_http(&done);

    let stale = sync.set_session(OLD_TOKEN, &json!({}));
    assert_eq!(stale["renewedSessionWorkflowId"], workflow_id);
    let adopted = sync.set_session(NEW_TOKEN, &json!({}));
    assert_eq!(adopted["renewedSessionWorkflowId"], workflow_id);

    let other = sync.set_session("third-session-token-0123456789", &json!({}));
    assert!(other["renewedSessionWorkflowId"].is_null());
    assert_eq!(sync.claim(&workflow_id, OLD_TOKEN)["found"], false);

    // A late refusal of the earlier session says nothing about this one.
    let late = sync.expire(ticket_id);
    assert_eq!(late["sessionStanding"], "usable");
    assert!(
        !late.to_string().contains("/auth/challenge"),
        "renewed a session that was not refused: {late}"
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
    assert!(effect(&sync.call("syncStep", &json!({})), "sendHttp").is_none());

    let timer_id = timer["timerId"].clone();
    sync.host.advance_ms(2_000);
    let retry = sync.call("syncOnTimer", &json!({ "timerId": timer_id }));
    let done = sync.finish_renewal(&retry);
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
            sync.call(
                "syncDeliverHttpError",
                &json!({ "requestId": request_id, "message": "failed", "responseRejected": rejected }),
            );
            sync.host.advance_ms(60_000);
            status = sync.call("syncStep", &json!({}));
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
        assert!(effect(&sync.call("syncStep", &json!({})), "sendHttp").is_none());

        let signed_in = sync.set_session(NEW_TOKEN, &json!({}));
        assert_eq!(signed_in["sessionStanding"], "usable");
        assert_eq!(
            bearer(&sync.call("syncStep", &json!({}))),
            format!("Bearer {NEW_TOKEN}")
        );
    }

    let mut unenrolled = Sync::open(false, &json!({}));
    let refused = unenrolled.refuse_first_request();
    assert_eq!(refused["sessionStanding"], "sign_in_required");
    assert!(effect(&refused, "sendHttp").is_none());
}

#[test]
fn renewal_presents_the_trusted_device_token() {
    let mut sync = Sync::open(true, &json!({}));
    let login = sync.call(
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "claimToken": "claim-nonce-0123456789",
            "userId": "u-1",
            "useEnrolledDeviceKey": true,
            "twoFactorDeviceToken": "trusted-device-1",
        }),
    );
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
    let offline = sync.call("syncSetOnline", &json!({ "online": false }));
    assert!(offline["lastWorkflowResult"].is_null(), "{offline}");
    let online = sync.call("syncSetOnline", &json!({ "online": true }));
    let done = sync.finish_renewal(&online);
    assert!(done["renewedSessionWorkflowId"].is_u64());
}

#[test]
fn user_workflows_wait_for_a_due_renewal_but_logout_does_not() {
    let mut sync = Sync::open(true, &json!({}));
    let challenge = sync.refuse_first_request();
    let (challenge_id, _, _, _) = first_http(&challenge);
    sync.deliver(challenge_id, 503, &json!({ "error": "unavailable" }));

    for (method, params) in [
        ("remoteAuthWorkflow", json!({ "operation": "listSessions" })),
        (
            "syncQueryContainerProjections",
            json!({ "containerIds": ["ctr-1"] }),
        ),
        ("syncFetchPurgeProof", json!({ "documentId": "doc-1" })),
    ] {
        let waiting = call_raw(&sync.host, &mut sync.state, method, &params);
        assert_eq!(waiting["code"], "sync_http_busy", "{method}: {waiting}");
    }
    let logout = sync.call("remoteAuthWorkflow", &json!({ "operation": "logout" }));
    assert!(first_http(&logout).2.ends_with("/auth/logout"));
}

#[test]
fn server_closes_reconnect_instead_of_waiting_for_a_new_session() {
    for code in [1008, 1013] {
        let mut sync = Sync::open(
            true,
            &json!({ "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 } }),
        );
        let step = sync.call("syncStep", &json!({}));
        assert!(effect(&step, "connectWebSocket").is_some(), "{step}");
        sync.call("syncOnWsOpen", &json!({}));
        sync.call("syncOnWsClose", &json!({ "code": code }));
        sync.host.advance_ms(1_000);
        let mut step = sync.call("syncStep", &json!({}));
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
fn repeated_refusals_back_off_and_unclear_failures_are_bounded() {
    let refused = |now_ms| SessionEvent::Refused { now_ms };
    let fresh = SessionStanding::Usable { last_renewal: None };
    let first = transition_session_standing(fresh, refused(100));
    assert_eq!(
        first,
        SessionStanding::Due {
            attempt: 0,
            at_ms: 100
        }
    );

    let renewed = SessionStanding::Usable {
        last_renewal: Some(CompletedRenewal::new(1_000, 2, 7)),
    };
    assert_eq!(
        transition_session_standing(renewed, refused(2_000)),
        SessionStanding::Due {
            attempt: 3,
            at_ms: 10_000
        }
    );
    assert_eq!(
        transition_session_standing(renewed, refused(61_000)),
        SessionStanding::Due {
            attempt: 0,
            at_ms: 61_000
        }
    );

    let mut state = first;
    let mut attempts = 0;
    while state != SessionStanding::HostSignInRequired {
        state = transition_session_standing(state, SessionEvent::Started { workflow_id: 1 });
        state = transition_session_standing(
            state,
            SessionEvent::Failed {
                failure: RenewalFailure::Unclear,
                now_ms: 0,
            },
        );
        attempts += 1;
        assert!(attempts <= 3);
    }
    assert_eq!(attempts, 3);
    assert_eq!(transition_session_standing(state, refused(5)), state);
}

#[test]
fn every_installed_sign_in_keeps_its_trusted_device_token() {
    let kept = |issued: Option<&str>, presented: Option<&str>| {
        let authed = AuthenticatedSession {
            session: SessionContext {
                user_id: "u-1".to_owned(),
                token: NEW_TOKEN.to_owned(),
                issued_at_ms: 1,
                login_ws_ticket: None,
            },
            organization_id: None,
            root_container_id: None,
            is_root: false,
            two_factor_device_token: issued.map(str::to_owned),
            user_device_head_version: None,
            user_device_head_state_hash: None,
        };
        match AuthSessionTransition::install(&authed, presented) {
            AuthSessionTransition::Install {
                two_factor_device_token,
                ..
            } => two_factor_device_token.map(|token| token.to_string()),
            _ => unreachable!("install always installs"),
        }
    };
    assert_eq!(
        kept(Some("issued"), Some("presented")).as_deref(),
        Some("issued")
    );
    assert_eq!(kept(None, Some("presented")).as_deref(), Some("presented"));
    assert_eq!(kept(None, None), None);
}
