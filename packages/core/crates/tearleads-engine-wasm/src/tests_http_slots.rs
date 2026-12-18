//! Foreground workflows running beside background sync: the read pool, the
//! exclusive drain, per-organization read models, and cancellation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::session_state::WasmEngineState;
use crate::sync_http_slots::READ_MODEL_BUSY_MESSAGE;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{
    call_ok, call_raw, deliver_json, enroll_signing_device, first_http,
};

/// Drain lease plus a margin.
const PAST_LEASE_MS: u64 = 2_001;

pub(crate) struct Sync {
    pub(crate) host: NativeCallbackHost,
    pub(crate) state: WasmEngineState,
}

impl Sync {
    /// Opens an authenticated runtime whose first background request, for a
    /// realtime ticket, is in flight. Returns that request's ID.
    pub(crate) fn with_background_request() -> (Self, u64) {
        let mut sync = Self {
            host: NativeCallbackHost::open_memory().unwrap(),
            state: WasmEngineState::new(),
        };
        sync.call("migrateSchema", &json!({}));
        enroll_signing_device(&sync.host, "dev-1");
        sync.call(
            "syncInit",
            &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" }),
        );
        sync.call(
            "syncSetSession",
            &json!({ "userId": "u-1", "token": "session-token-0123456789", "issuedAtMs": 1 }),
        );
        let (ticket, _, url, _) = first_http(&sync.call("syncStep", &json!({})));
        assert!(url.ends_with("/auth/ws-ticket"), "{url}");
        (sync, ticket)
    }

    pub(crate) fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    pub(crate) fn deliver(&mut self, request_id: u64, status: u16, body: &Value) -> Value {
        deliver_json(&self.host, &mut self.state, request_id, status, body)
    }

    /// Starts a read that never replays, returning its request ID.
    pub(crate) fn start_read(&mut self, container_id: &str) -> u64 {
        let started = self.call(
            "syncQueryContainerProjections",
            &json!({ "containerIds": [container_id] }),
        );
        first_http(&started).0
    }

    fn refuse(&mut self, method: &str, params: &Value) -> String {
        let refused = call_raw(&self.host, &mut self.state, method, params);
        assert_eq!(refused["ok"], false, "{refused}");
        assert_eq!(refused["code"], "sync_http_busy", "{refused}");
        refused["message"].as_str().unwrap_or_default().to_owned()
    }

    pub(crate) fn try_exclusive(&mut self) -> Value {
        call_raw(
            &self.host,
            &mut self.state,
            "remoteAuthWorkflow",
            &json!({ "operation": "revokeSession", "sessionId": "a".repeat(64) }),
        )
    }

    fn refuse_exclusive(&mut self) {
        let refused = self.try_exclusive();
        assert_eq!(refused["code"], "sync_http_busy", "{refused}");
    }

    pub(crate) fn ticket_answer() -> Value {
        json!({ "ticket": "ws-ticket-1" })
    }
}

pub(crate) fn sends_http(status: &Value) -> bool {
    status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|effect| effect["type"] == "sendHttp")
}

pub(crate) fn timer(status: &Value) -> (u64, u64) {
    let effect = status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|effect| effect["type"] == "scheduleTimer")
        .unwrap_or_else(|| panic!("expected a timer, got {status}"));
    (
        effect["timerId"].as_u64().unwrap(),
        effect["delayMs"].as_u64().unwrap(),
    )
}

#[test]
fn reads_start_beside_background_sync_until_the_pool_is_full() {
    let (mut sync, ticket) = Sync::with_background_request();
    let reads: Vec<u64> = (0..4)
        .map(|i| sync.start_read(&format!("ctr-{i}")))
        .collect();

    let status = sync.call("syncStatus", &json!({}));
    assert_eq!(
        status["activeHttpRequestIds"],
        json!([ticket, reads[0], reads[1], reads[2], reads[3]])
    );
    assert_eq!(status["activeForegroundWorkflowIds"], json!(reads));
    assert_eq!(status["pendingHttpRequestId"], json!(ticket));
    assert_eq!(status["canStartForegroundConcurrent"], false);
    sync.refuse(
        "syncQueryContainerProjections",
        &json!({ "containerIds": ["ctr-5"] }),
    );

    // Answers settle in any order, each for its own caller.
    let settled = sync.deliver(reads[2], 500, &json!({ "error": "no" }));
    assert_eq!(settled["lastWorkflowResult"]["requestId"], json!(reads[2]));
    assert_eq!(settled["canStartForegroundConcurrent"], true);
    sync.start_read("ctr-5");
}

#[test]
fn background_sync_continues_beside_a_read() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = sync.start_read("ctr-1");
    let next = sync.deliver(ticket, 200, &Sync::ticket_answer());
    sync.call("syncOnWsOpen", &json!({}));
    let crawl = sync.call("syncRefreshRootLane", &json!({}));
    assert!(sends_http(&next) || sends_http(&crawl), "{next} {crawl}");
    let status = sync.call("syncStatus", &json!({}));
    let active = status["activeHttpRequestIds"].as_array().unwrap();
    assert_eq!(active.len(), 2);
    assert_eq!(active[0], json!(read));
}

#[test]
fn a_refused_exclusive_workflow_gets_the_next_turn() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = sync.start_read("ctr-1");
    sync.call("syncRequestCrawl", &json!({}));
    sync.refuse_exclusive();

    // Nothing new starts while the work in flight drains.
    sync.refuse(
        "syncQueryContainerProjections",
        &json!({ "containerIds": ["ctr-2"] }),
    );
    let drained = sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert!(!sends_http(&drained), "{drained}");
    assert_eq!(drained["canStartExclusive"], false);
    let drained = sync.deliver(read, 500, &json!({ "error": "no" }));
    assert!(!sends_http(&drained), "{drained}");
    assert_eq!(drained["canStartExclusive"], true);

    let started = sync.try_exclusive();
    let (exclusive, _, url, _) = first_http(&started["result"]);
    assert!(url.contains("/auth/sessions/"), "{url}");
    sync.refuse(
        "syncQueryContainerProjections",
        &json!({ "containerIds": ["ctr-2"] }),
    );

    let resumed = sync.deliver(exclusive, 200, &json!({}));
    assert!(sends_http(&resumed), "{resumed}");
}

#[test]
fn an_abandoned_drain_lets_background_sync_resume() {
    let (mut sync, ticket) = Sync::with_background_request();
    sync.call("syncRequestCrawl", &json!({}));
    sync.refuse_exclusive();
    let drained = sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert!(!sends_http(&drained), "{drained}");
    let (timer_id, delay_ms) = timer(&drained);
    assert!(delay_ms < PAST_LEASE_MS, "{delay_ms}");

    sync.host.advance_ms(PAST_LEASE_MS);
    let resumed = sync.call("syncOnTimer", &json!({ "timerId": timer_id }));
    assert!(sends_http(&resumed), "{resumed}");
}

#[test]
fn a_caller_that_keeps_asking_outlasts_a_slow_background_request() {
    let (mut sync, ticket) = Sync::with_background_request();
    sync.call("syncRequestCrawl", &json!({}));
    for _ in 0..4 {
        sync.refuse_exclusive();
        sync.host.advance_ms(PAST_LEASE_MS - 500);
    }
    let drained = sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert!(!sends_http(&drained), "{drained}");
    assert_eq!(sync.try_exclusive()["ok"], true);
}

#[test]
fn one_pass_at_a_time_reads_an_organization() {
    let (mut sync, _) = Sync::with_background_request();
    let read_model = |org: &str| {
        json!({
            "operation": "syncReadModel",
            "organizationId": org,
            "requesterUserId": "u-1",
        })
    };
    sync.call("remoteOrgWorkflow", &read_model("org-1"));
    // The refusal names its cause, since the status goes on saying reads can start.
    let refused = sync.refuse("remoteOrgWorkflow", &read_model("org-1"));
    assert_eq!(refused, READ_MODEL_BUSY_MESSAGE);
    let status = sync.call("remoteOrgWorkflow", &read_model("org-2"));
    assert_eq!(status["canStartForegroundConcurrent"], true, "{status}");

    // The membership list is one read model too.
    let memberships = json!({ "operation": "listUserOrganizations" });
    sync.call("remoteOrgWorkflow", &memberships);
    let refused = sync.refuse("remoteOrgWorkflow", &memberships);
    assert_eq!(refused, READ_MODEL_BUSY_MESSAGE);
}

#[test]
fn going_offline_answers_every_waiting_caller() {
    let (mut sync, _) = Sync::with_background_request();
    let reads: Vec<u64> = (0..3)
        .map(|i| sync.start_read(&format!("ctr-{i}")))
        .collect();
    let offline = sync.call("syncSetOnline", &json!({ "online": false }));
    let cancelled: Vec<Value> = offline["cancelledWorkflowResults"]
        .as_array()
        .unwrap()
        .iter()
        .map(|result| {
            assert_eq!(result["ok"], false);
            result["requestId"].clone()
        })
        .collect();
    assert_eq!(json!(cancelled), json!(reads));
    assert_eq!(
        offline["lastWorkflowResult"],
        offline["cancelledWorkflowResults"][0]
    );
    assert_eq!(offline["activeHttpRequestIds"], json!([]));
    assert_eq!(
        sync.call("syncStatus", &json!({}))["cancelledWorkflowResults"],
        json!([])
    );
}

#[test]
fn both_ways_of_signing_out_overtake_other_work() {
    for (method, params) in [
        ("syncLogout", json!({ "revokeSession": true })),
        ("remoteAuthWorkflow", json!({ "operation": "logout" })),
    ] {
        let (mut sync, _) = Sync::with_background_request();
        let reads = [sync.start_read("ctr-1"), sync.start_read("ctr-2")];
        let out = sync.call(method, &params);
        let (logout, _, url, _) = first_http(&out);
        assert!(url.ends_with("/auth/logout"), "{url}");
        assert_eq!(
            out["cancelledWorkflowResults"].as_array().unwrap().len(),
            reads.len()
        );
        assert_eq!(out["activeHttpRequestIds"], json!([logout]));
        let done = sync.deliver(logout, 200, &json!({}));
        assert_eq!(done["lifecycle"], "logged_out", "{method}");
        let late = sync.deliver(reads[0], 200, &json!({ "results": [] }));
        assert!(late["lastWorkflowResult"].is_null());
    }
}

#[test]
fn a_read_never_answers_another_users_session() {
    let (mut sync, _) = Sync::with_background_request();
    let read = sync.start_read("ctr-1");
    let engine = &mut sync.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = "u-2".to_owned();
    engine.replace_session_snapshot(Some(other));
    let settled = sync.deliver(read, 200, &json!({ "results": [] }));
    let result = &settled["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(read));
    assert_eq!(result["ok"], false);
    assert!(result["error"].as_str().unwrap().contains("user changed"));
}

#[test]
fn two_refusals_of_one_session_renew_it_once() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = sync.start_read("ctr-1");
    let expired = json!({ "error": "Session expired", "code": "session_refresh_required" });

    let first = sync.deliver(read, 401, &expired);
    assert_eq!(first["sessionStanding"], "renewing");
    assert_eq!(first["lastWorkflowResult"]["ok"], false);
    // The refused read says so in the words of one cut short for the renewal,
    // since its result has no error code for its caller to go by.
    assert_eq!(
        first["lastWorkflowResult"]["error"],
        "the session is being renewed"
    );
    assert!(!sends_http(&first), "renewal waits for the other request");
    let message = sync.refuse(
        "syncQueryContainerProjections",
        &json!({ "containerIds": ["ctr-2"] }),
    );
    assert!(message.contains("being renewed"), "{message}");

    let second = sync.deliver(ticket, 401, &expired);
    let (_, _, url, _) = first_http(&second);
    assert!(url.ends_with("/auth/challenge"), "{url}");
    assert_eq!(second["activeHttpRequestIds"].as_array().unwrap().len(), 1);
    assert_eq!(second["activeForegroundWorkflowIds"], json!([]));
}
