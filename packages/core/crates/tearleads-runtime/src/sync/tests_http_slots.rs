//! Foreground workflows running beside background sync: the read pool, the
//! exclusive drain, per-organization read models, and cancellation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::auth::tests_remote_auth_ops::{
    call_ok, deliver_json, enroll_signing_device, first_http,
};
use crate::session_state::WasmEngineState;
use crate::sync::sync_http_slots::READ_MODEL_BUSY_MESSAGE;
use crate::test_host::{NativeCallbackHost, find_send_http_effect, sync_on_timer_proto};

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
        crate::test_host::migrate_schema_proto(&sync.host, &mut sync.state);
        enroll_signing_device(&sync.host, "dev-1");
        let _ = crate::test_host::sync_init_origin_proto(
            &sync.host,
            &mut sync.state,
            "https://api.example",
            None,
            "u-1",
            "dev-1",
        );
        let _ = crate::test_host::sync_set_session_proto(
            &sync.host,
            &mut sync.state,
            "u-1",
            "session-token-0123456789",
            1,
            None,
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

    /// Starts a read that keeps nothing, returning its request ID.
    pub(crate) fn start_read(&mut self) -> u64 {
        let status = crate::test_host::auth_op_proto(
            &self.host,
            &mut self.state,
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListSessions,
        );
        crate::test_host::find_proto_http(&status).unwrap().0
    }

    fn refuse_read(&mut self) -> String {
        let req = crate::test_host::auth_op_req(
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListSessions,
        );
        let refused = crate::test_host::remote_auth_res_proto(&self.host, &mut self.state, &req)
            .expect_err("expected sync_http_busy");
        crate::test_host::assert_proto_err_tag(
            &refused,
            tearleads_proto::v1::ErrorCode::InvalidArgument,
            "sync_http_busy",
        );
        refused.message
    }

    fn refuse_org(
        &mut self,
        req: &tearleads_proto::engine::v1::RemoteOrgWorkflowRequest,
    ) -> String {
        let refused = crate::test_host::remote_org_res_proto(&self.host, &mut self.state, req)
            .expect_err("expected sync_http_busy");
        crate::test_host::assert_proto_err_tag(
            &refused,
            tearleads_proto::v1::ErrorCode::InvalidArgument,
            "sync_http_busy",
        );
        refused
            .message
            .strip_prefix("[sync_http_busy] ")
            .unwrap_or(&refused.message)
            .to_owned()
    }

    pub(crate) fn try_exclusive(&mut self) -> Value {
        let mut req = crate::test_host::auth_op_req(
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::RevokeSession,
        );
        req.session_id = Some("a".repeat(64));
        match crate::test_host::remote_auth_res_proto(&self.host, &mut self.state, &req) {
            Ok(status) => json!({
                "ok": true,
                "result": crate::test_host::proto_status_to_test_json(&status),
            }),
            Err(err) => {
                let code = err
                    .message
                    .strip_prefix('[')
                    .and_then(|s| s.split(']').next())
                    .unwrap_or("");
                json!({ "ok": false, "code": code, "message": err.message })
            }
        }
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
    let reads: Vec<u64> = (0..4).map(|_| sync.start_read()).collect();

    let status = crate::test_host::sync_status_proto(&sync.host, &mut sync.state);
    assert_eq!(
        status.active_http_request_ids,
        vec![ticket, reads[0], reads[1], reads[2], reads[3]]
    );
    assert_eq!(status.active_foreground_workflow_ids, reads);
    assert_eq!(status.pending_http_request_id, Some(ticket));
    assert!(!status.can_start_foreground_concurrent);
    let _ = sync.refuse_read();

    // Answers settle in any order, each for its own caller.
    let settled = sync.deliver(reads[2], 500, &json!({ "error": "no" }));
    assert_eq!(settled["lastWorkflowResult"]["requestId"], json!(reads[2]));
    assert_eq!(settled["canStartForegroundConcurrent"], true);
    sync.start_read();
}

#[test]
fn background_sync_continues_beside_a_read() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = sync.start_read();
    let next = sync.deliver(ticket, 200, &Sync::ticket_answer());
    let _ = crate::test_host::sync_on_ws_open_proto(&sync.host, &mut sync.state);
    let crawl = crate::test_host::sync_refresh_root_lane_proto(
        &sync.host,
        &mut sync.state,
        &crate::test_host::sync_refresh_root_req(false, None),
    );
    assert!(
        sends_http(&next) || crate::test_host::find_send_http_effect(&crawl).is_some(),
        "{next} {crawl:?}"
    );
    let status = crate::test_host::sync_status_proto(&sync.host, &mut sync.state);
    assert_eq!(status.active_http_request_ids.len(), 2);
    assert_eq!(status.active_http_request_ids[0], read);
}

#[test]
fn a_refused_exclusive_workflow_gets_the_next_turn() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = sync.start_read();
    let _ = crate::test_host::sync_request_crawl_proto(&sync.host, &mut sync.state, None, None);
    sync.refuse_exclusive();

    // Nothing new starts while the work in flight drains.
    let _ = sync.refuse_read();
    let drained = sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert!(!sends_http(&drained), "{drained}");
    assert_eq!(drained["canStartExclusive"], false);
    let drained = sync.deliver(read, 500, &json!({ "error": "no" }));
    assert!(!sends_http(&drained), "{drained}");
    assert_eq!(drained["canStartExclusive"], true);

    let started = sync.try_exclusive();
    let (exclusive, _, url, _) = first_http(&started["result"]);
    assert!(url.contains("/auth/sessions/"), "{url}");
    let _ = sync.refuse_read();

    let resumed = sync.deliver(exclusive, 200, &json!({}));
    assert!(sends_http(&resumed), "{resumed}");
}

#[test]
fn an_abandoned_drain_lets_background_sync_resume() {
    let (mut sync, ticket) = Sync::with_background_request();
    let _ = crate::test_host::sync_request_crawl_proto(&sync.host, &mut sync.state, None, None);
    sync.refuse_exclusive();
    let drained = sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert!(!sends_http(&drained), "{drained}");
    let (timer_id, delay_ms) = timer(&drained);
    assert!(delay_ms < PAST_LEASE_MS, "{delay_ms}");

    sync.host.advance_ms(PAST_LEASE_MS);
    let resumed = sync_on_timer_proto(&sync.host, &mut sync.state, timer_id);
    assert!(find_send_http_effect(&resumed).is_some(), "{resumed:?}");
}

#[test]
fn a_caller_that_keeps_asking_outlasts_a_slow_background_request() {
    let (mut sync, ticket) = Sync::with_background_request();
    let _ = crate::test_host::sync_request_crawl_proto(&sync.host, &mut sync.state, None, None);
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
    let read_model = |org: &str| crate::test_host::org_sync_read_model_req(org, "u-1");
    let _ = crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &read_model("org-1"));
    // The refusal names its cause, since the status goes on saying reads can start.
    assert_eq!(
        sync.refuse_org(&read_model("org-1")),
        READ_MODEL_BUSY_MESSAGE
    );
    let status =
        crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &read_model("org-2"));
    assert!(status.can_start_foreground_concurrent, "{status:?}");

    // The membership list is one read model too.
    let memberships = crate::test_host::org_op_req(
        tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::ListUserOrganizations,
    );
    let _ = crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &memberships);
    assert_eq!(sync.refuse_org(&memberships), READ_MODEL_BUSY_MESSAGE);
}

#[test]
fn going_offline_answers_every_waiting_caller() {
    let (mut sync, _) = Sync::with_background_request();
    let reads: Vec<u64> = (0..3).map(|_| sync.start_read()).collect();
    let offline = crate::test_host::sync_set_online_proto(&sync.host, &mut sync.state, false);
    let cancelled: Vec<u64> = offline
        .cancelled_workflow_results
        .iter()
        .map(|entry| match entry.result.as_ref() {
            Some(tearleads_proto::engine::v1::sync_workflow_result::Result::RemoteWorkflow(wf)) => {
                assert!(!wf.ok);
                wf.request_id.unwrap()
            }
            other => panic!("expected remote workflow result, got {other:?}"),
        })
        .collect();
    assert_eq!(cancelled, reads);
    assert_eq!(
        offline.last_workflow_result.as_ref(),
        Some(&offline.cancelled_workflow_results[0])
    );
    assert_eq!(offline.active_http_request_ids.len(), 0);
    assert_eq!(
        crate::test_host::sync_status_proto(&sync.host, &mut sync.state)
            .cancelled_workflow_results
            .len(),
        0
    );
}

#[test]
fn both_ways_of_signing_out_overtake_other_work() {
    for is_sync_logout in [true, false] {
        let (mut sync, _) = Sync::with_background_request();
        let reads = [sync.start_read(), sync.start_read()];
        let out = if is_sync_logout {
            crate::test_host::sync_logout_with_revoke_proto(&sync.host, &mut sync.state, Some(true))
        } else {
            let mut req = tearleads_proto::engine::v1::RemoteAuthWorkflowRequest::default();
            req.operation = tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Logout as i32;
            crate::test_host::remote_auth_proto(&sync.host, &mut sync.state, &req)
        };
        let logout_req = crate::test_host::find_send_http_effect(&out).expect("logout http");
        assert!(
            logout_req.url.ends_with("/auth/logout"),
            "{}",
            logout_req.url
        );
        assert_eq!(out.cancelled_workflow_results.len(), reads.len());
        assert_eq!(out.active_http_request_ids, vec![logout_req.request_id]);
        let done = sync.deliver(logout_req.request_id, 200, &json!({}));
        assert_eq!(
            done["lifecycle"], "logged_out",
            "is_sync_logout={is_sync_logout}"
        );
        let late = sync.deliver(reads[0], 200, &json!({ "sessions": [] }));
        assert!(late["lastWorkflowResult"].is_null());
    }
}

#[test]
fn a_read_never_answers_another_users_session() {
    let (mut sync, _) = Sync::with_background_request();
    let read = sync.start_read();
    let engine = &mut sync.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = "u-2".to_owned();
    engine.replace_session_snapshot(Some(other));
    let settled = sync.deliver(read, 200, &json!({ "sessions": [] }));
    let result = &settled["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(read));
    assert_eq!(result["ok"], false);
    assert!(result["error"].as_str().unwrap().contains("user changed"));
}

#[test]
fn two_refusals_of_one_session_renew_it_once() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = sync.start_read();
    let expired = json!({ "error": "Session expired", "code": "session_refresh_required" });

    let first = sync.deliver(read, 401, &expired);
    assert_eq!(first["sessionStanding"], "renewing");
    assert_eq!(first["lastWorkflowResult"]["ok"], false);
    // The caller of the refused read tells it by this from any other failure.
    assert_eq!(
        first["lastWorkflowResult"]["errorCode"],
        "session_refresh_required"
    );
    assert!(!sends_http(&first), "renewal waits for the other request");
    let message = sync.refuse_read();
    assert!(message.contains("being renewed"), "{message}");

    let second = sync.deliver(ticket, 401, &expired);
    let (_, _, url, _) = first_http(&second);
    assert!(url.ends_with("/auth/challenge"), "{url}");
    assert_eq!(second["activeHttpRequestIds"].as_array().unwrap().len(), 1);
    assert_eq!(second["activeForegroundWorkflowIds"], json!([]));
}
