//! Tests for background organization read-model scheduling, failure backoff,
//! urgent revocation delivery, and pause interruption (#3424).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::editing::DocumentSessionManager;

use super::*;
use crate::proto_system::migrate_schema_core;
use crate::session_state::{SyncHostDeps, WasmEngineState};
use crate::sync::sync_org_policy_warm::tests::acknowledged_runtime;
use crate::test_host::FaultySqlHost;

struct BgOrgHarness {
    host: FaultySqlHost,
    rt: WasmSyncRuntime,
    sessions: DocumentSessionManager,
}

impl BgOrgHarness {
    fn new(org_id: &str, seed_cursor: Option<&str>) -> Self {
        let host = FaultySqlHost::open_memory().unwrap();
        let mut state = WasmEngineState::default();
        migrate_schema_core(&host, &mut state).unwrap();
        if let Some(cursor) = seed_cursor {
            seed_applied_cursor(&host, org_id, "user-1", cursor);
        }
        Self {
            host,
            rt: acknowledged_runtime(org_id),
            sessions: DocumentSessionManager::default(),
        }
    }

    fn step_reqs(&mut self) -> Vec<(u64, String)> {
        let mut deps = SyncHostDeps {
            blob_encryption: None,
            editing_sessions: &mut self.sessions,
        };
        read_model_requests(&self.rt.step(&self.host, &mut deps))
    }

    fn deliver(&mut self, req_id: u64, resp: HttpResponse) -> Vec<(u64, String)> {
        let mut deps = SyncHostDeps {
            blob_encryption: None,
            editing_sessions: &mut self.sessions,
        };
        let (fx, _) = self
            .rt
            .deliver_http(&self.host, &mut deps, req_id, Ok(resp));
        read_model_requests(&fx)
    }

    fn ws_frame(&mut self, frame: &str) -> Vec<(u64, String)> {
        let mut deps = SyncHostDeps {
            blob_encryption: None,
            editing_sessions: &mut self.sessions,
        };
        read_model_requests(&self.rt.on_ws_frame(&self.host, &mut deps, frame).unwrap())
    }
}

fn read_model_requests(effects: &[HostEffect]) -> Vec<(u64, String)> {
    effects
        .iter()
        .filter_map(|fx| match fx {
            HostEffect::SendHttp {
                request_id,
                request,
            } if request.url.contains("/read-model") => Some((*request_id, request.url.clone())),
            _ => None,
        })
        .collect()
}

fn seed_applied_cursor(host: &FaultySqlHost, org_id: &str, user_id: &str, cursor: &str) {
    let mut storage = HostStoragePort::new(host);
    let hash = "a".repeat(64);
    storage
        .exec(&SqlQuery {
            sql: "INSERT INTO organization_read_model_state \
                  (organization_id, cursor, member_group_id, member_group_state_hash, \
                   organization_state_hash, organization_state_version, organization_key_epoch, \
                   organization_key_fingerprint, organization_member_count, updated_at) \
                  VALUES (?, ?, ?, ?, ?, 1, 1, ?, 1, ?)"
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(cursor.to_owned()),
                SqlValue::Text("grp-members".to_owned()),
                SqlValue::Text(hash.clone()),
                SqlValue::Text(hash.clone()),
                SqlValue::Text(hash),
                SqlValue::Text("2026-04-01T00:00:00.000Z".to_owned()),
            ],
        })
        .unwrap();
    storage
        .exec(&SqlQuery {
            sql: "INSERT INTO organization_read_model_requesters \
                  (organization_id, user_id, applied_cursor, is_org_admin, updated_at) \
                  VALUES (?, ?, ?, 1, ?)"
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(user_id.to_owned()),
                SqlValue::Text(cursor.to_owned()),
                SqlValue::Text("2026-04-01T00:00:00.000Z".to_owned()),
            ],
        })
        .unwrap();
}

fn delta_page_response(org_id: &str, next_cursor: &str, has_more: bool) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: Vec::new(),
        body: json!({
            "version": 6,
            "organizationId": org_id,
            "mode": "delta",
            "hasMore": has_more,
            "nextCursor": next_cursor,
            "currentUser": { "isOrgAdmin": true },
            "lanes": {}
        })
        .to_string()
        .into_bytes(),
    }
}

fn http_503_response() -> HttpResponse {
    HttpResponse {
        status: 503,
        headers: Vec::new(),
        body: br#"{"error":"temporarily unavailable"}"#.to_vec(),
    }
}

#[test]
fn org_read_model_sync_state_machine_transitions() {
    let due = OrgReadModelSyncState::transition(
        None,
        OrgReadModelSyncEvent::Hint {
            expected_cursor: Some("cur-1".to_owned()),
        },
    );
    assert_eq!(
        due,
        OrgReadModelSyncState::Due {
            expected_cursor: Some("cur-1".to_owned()),
            revocation: false,
        }
    );
    let rest1 = OrgReadModelSyncState::transition(
        None,
        OrgReadModelSyncEvent::Failed {
            prior_attempts: 0,
            now_ms: 10_000,
            revocation: false,
        },
    );
    assert_eq!(
        rest1,
        OrgReadModelSyncState::Resting {
            retry_at_ms: 20_000,
            attempts: 1,
            revocation: false,
        }
    );
    let rest2 = OrgReadModelSyncState::transition(
        Some(rest1),
        OrgReadModelSyncEvent::Failed {
            prior_attempts: 1,
            now_ms: 20_000,
            revocation: false,
        },
    );
    assert_eq!(
        rest2,
        OrgReadModelSyncState::Resting {
            retry_at_ms: 40_000,
            attempts: 2,
            revocation: false,
        }
    );
    assert_eq!(
        OrgReadModelSyncState::transition(Some(rest2), OrgReadModelSyncEvent::Urgent),
        OrgReadModelSyncState::Due {
            expected_cursor: None,
            revocation: true,
        }
    );
    assert_eq!(
        OrgReadModelSyncState::transition(
            Some(due.clone()),
            OrgReadModelSyncEvent::Failed {
                prior_attempts: 0,
                now_ms: 50_000,
                revocation: false,
            }
        ),
        due
    );
}

#[test]
fn bg_read_model_503_backs_off_then_retries_once_after_deadline() {
    let mut h = BgOrgHarness::new("org-1", None);
    h.rt.org_read_model_syncs
        .enqueue_hint("org-1", Some("cur-1".to_owned()));
    let reqs = h.step_reqs();
    assert_eq!(reqs.len(), 1);

    let t0 = h.host.now_ms();
    assert_eq!(h.deliver(reqs[0].0, http_503_response()), Vec::new());
    assert_eq!(h.rt.org_read_model_retry_wakeup_ms(), Some(t0 + 10_000));

    h.host.inner.advance_ms(9_999);
    assert_eq!(h.step_reqs(), Vec::new());

    h.host.inner.advance_ms(1);
    let retry_reqs = h.step_reqs();
    assert_eq!(retry_reqs.len(), 1);
    assert_eq!(h.deliver(retry_reqs[0].0, http_503_response()), Vec::new());
    assert_eq!(h.rt.org_read_model_retry_wakeup_ms(), Some(t0 + 30_000));
}

#[test]
fn bg_read_model_storage_busy_backs_off_on_apply_and_start() {
    // Part A: storage Busy during apply_page_result schedules backoff instead of dropping.
    let mut h = BgOrgHarness::new("org-1", Some("cur-1"));
    h.rt.org_read_model_syncs
        .enqueue_hint("org-1", Some("cur-2".to_owned()));
    let req_id = h.step_reqs()[0].0;
    let t0 = h.host.now_ms();
    h.host
        .fail_matching
        .set(Some("busy:organization_read_model_state"));
    assert_eq!(
        h.deliver(req_id, delta_page_response("org-1", "cur-2", false)),
        Vec::new()
    );
    h.host.fail_matching.set(None);
    assert_eq!(h.rt.org_read_model_retry_wakeup_ms(), Some(t0 + 10_000));
    h.host.inner.advance_ms(9_999);
    assert_eq!(h.step_reqs(), Vec::new());
    h.host.inner.advance_ms(1);
    assert_eq!(h.step_reqs().len(), 1);

    // Part B: storage Busy during OrgReadModelReconciler::start also schedules backoff.
    let mut h_start = BgOrgHarness::new("org-1", Some("cur-2"));
    let t1 = h_start.host.now_ms();
    h_start
        .rt
        .org_read_model_syncs
        .enqueue_hint("org-1", Some("cur-3".to_owned()));
    h_start
        .host
        .fail_matching
        .set(Some("busy:organization_read_model_state"));
    assert_eq!(h_start.step_reqs(), Vec::new());
    h_start.host.fail_matching.set(None);
    assert_eq!(
        h_start.rt.org_read_model_retry_wakeup_ms(),
        Some(t1 + 10_000)
    );
    h_start.host.inner.advance_ms(9_999);
    assert_eq!(h_start.step_reqs(), Vec::new());
    h_start.host.inner.advance_ms(1);
    assert_eq!(h_start.step_reqs().len(), 1);
}

#[test]
fn revocation_during_backoff_syncs_immediately() {
    let mut h = BgOrgHarness::new("org-1", Some("cur-1"));
    h.rt.org_read_model_syncs
        .enqueue_hint("org-1", Some("cur-2".to_owned()));
    let req_id = h.step_reqs()[0].0;
    let _ = h.deliver(req_id, http_503_response());
    h.host.inner.advance_ms(1_000);
    assert_eq!(h.step_reqs(), Vec::new());

    let revoke_frame = json!({
        "type": "organization_read_model_access_revoked",
        "organizationId": "org-1"
    })
    .to_string();
    assert_eq!(
        h.ws_frame(&revoke_frame).len(),
        1,
        "access revocation during backoff must dispatch immediately"
    );
}

#[test]
fn paused_org_stops_multipage_background_read_model_mid_flight() {
    let mut h = BgOrgHarness::new("org-1", Some("cur-1"));
    h.rt.org_read_model_syncs
        .enqueue_hint("org-1", Some("cur-3".to_owned()));
    let req_id = h.step_reqs()[0].0;

    let mut paused = StringSet::new();
    paused.insert("org-1".to_owned());
    h.rt.engine
        .load_organization_pauses(paused, StringMap::new());
    assert_eq!(
        h.deliver(req_id, delta_page_response("org-1", "cur-2", true)),
        Vec::new(),
        "paused org must not fetch page 2 of a background read-model pass"
    );
}

fn dummy_executor(org_id: &str) -> tearleads_engine::sync::executor::DefaultSyncLaneExecutor {
    tearleads_engine::sync::executor::DefaultSyncLaneExecutor::new(
        tearleads_engine::sync::mutations::author::ContainerMutationAuthor {
            organization_id: org_id.to_owned(),
            signer_user_id: "user-1".to_owned(),
            signer_device_id: "dev-1".to_owned(),
            signer_public_key: Vec::new(),
            signer_secret_key: zeroize::Zeroizing::new(Vec::new()),
        },
        tearleads_engine::sync::mutations::wraps::CallerUnwrapKeys::default(),
        "documents".to_owned(),
        1_u64,
    )
}

#[test]
fn switching_active_org_clears_old_org_resting_retry() {
    let mut h = BgOrgHarness::new("org-a", Some("cur-1"));
    let mut fx = Vec::new();
    h.rt.install_credentials(&h.host, dummy_executor("org-a"), &mut fx);
    h.rt.schedule_bg_org_read_model_retry("org-a", 0, false, h.host.now_ms());
    assert!(h.rt.org_read_model_retry_wakeup_ms().is_some());

    // Real org switch via install_credentials must clear org-a's Resting retry.
    fx.clear();
    h.rt.install_credentials(&h.host, dummy_executor("org-b"), &mut fx);
    assert_eq!(h.rt.org_read_model_retry_wakeup_ms(), None);
}

#[test]
fn inflight_bg_read_model_503_after_org_switch_does_not_rearm_retry() {
    let mut h = BgOrgHarness::new("org-a", Some("cur-1"));
    let mut fx = Vec::new();
    h.rt.install_credentials(&h.host, dummy_executor("org-a"), &mut fx);
    h.rt.org_read_model_syncs
        .enqueue_hint("org-a", Some("cur-2".to_owned()));
    let req_id = h.step_reqs()[0].0;

    // Switch active org A -> B while A's background read-model GET is in flight.
    fx.clear();
    h.rt.install_credentials(&h.host, dummy_executor("org-b"), &mut fx);
    let _ = h.deliver(req_id, http_503_response());
    assert_eq!(
        h.rt.org_read_model_retry_wakeup_ms(),
        None,
        "stale 503 for inactive org-a must not re-arm background retries"
    );

    // A revocation pass for org-a still retries even after switching to org-b.
    h.rt.org_read_model_syncs.enqueue_urgent("org-a");
    let rev_req_id = h.step_reqs()[0].0;
    let _ = h.deliver(rev_req_id, http_503_response());
    assert!(
        h.rt.org_read_model_retry_wakeup_ms().is_some(),
        "revocation 503 must still schedule retry after org switch"
    );
}

#[test]
fn pause_table_busy_preserves_loaded_state_and_pump_recovers_from_failed() {
    let mut h = BgOrgHarness::new("org-1", Some("cur-1"));
    // Already in Read state: Busy during reinstall must keep Read intact (not block sync).
    h.host
        .fail_matching
        .set(Some("busy:organization_sync_pauses"));
    let mut fx = Vec::new();
    h.rt.install_credentials(&h.host, dummy_executor("org-1"), &mut fx);
    assert!(!h.rt.engine.is_organization_sync_blocked("org-1"));

    // If pauses failed to load before becoming Read, pump_effects recovers once Busy clears.
    h.rt.engine.forget_organization_pauses();
    h.rt.install_credentials(&h.host, dummy_executor("org-1"), &mut fx);
    assert!(h.rt.engine.is_organization_sync_blocked("org-1"));
    h.host.fail_matching.set(None);
    let _ = h.step_reqs();
    assert!(!h.rt.engine.is_organization_sync_blocked("org-1"));
}
