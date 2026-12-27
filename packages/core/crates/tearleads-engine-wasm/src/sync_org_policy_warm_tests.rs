//! Unit tests for the active-organization background policy warmer state machine.

#![allow(clippy::unwrap_used)]

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{WebSocketFrame, WebSocketState};
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::mutations::author::ContainerMutationAuthor;
use tearleads_engine::sync::mutations::wraps::CallerUnwrapKeys;
use zeroize::Zeroizing;

use super::*;
use crate::sync_effects::{EffectWebSocketPort, PendingHttpOp};
use crate::sync_state::DriverEvent;

#[test]
fn org_policy_warm_state_machine_transitions() {
    let due = OrgPolicyWarmStatus::Idle.next(OrgPolicyWarmEvent::Changed);
    assert_eq!(due, OrgPolicyWarmStatus::Due);
    assert_eq!(due.due_at_ms(), Some(0));

    let warming = due.next(OrgPolicyWarmEvent::Started { pass: 1 });
    assert_eq!(
        warming,
        OrgPolicyWarmStatus::Warming {
            pass: 1,
            again: false,
            attempts: 0,
        }
    );
    assert_eq!(warming.due_at_ms(), None);

    // Stale pass events are ignored.
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Interrupted { pass: 99 }),
        warming
    );
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Finished {
            pass: 99,
            retry_at_ms: None,
            attempts: 0,
        }),
        warming
    );

    // Change during warming queues one follow-up pass upon finish.
    let again = warming.next(OrgPolicyWarmEvent::Changed);
    assert_eq!(
        again,
        OrgPolicyWarmStatus::Warming {
            pass: 1,
            again: true,
            attempts: 0,
        }
    );
    assert_eq!(
        again.next(OrgPolicyWarmEvent::Finished {
            pass: 1,
            retry_at_ms: Some(12_000),
            attempts: 1,
        }),
        OrgPolicyWarmStatus::Due
    );

    // Clean finish settles to Idle; retry finish transitions to Resting, and
    // Started carries prior attempts into Warming.
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Finished {
            pass: 1,
            retry_at_ms: None,
            attempts: 0,
        }),
        OrgPolicyWarmStatus::Idle
    );
    let resting = warming.next(OrgPolicyWarmEvent::Finished {
        pass: 1,
        retry_at_ms: Some(10_000),
        attempts: 1,
    });
    assert_eq!(
        resting,
        OrgPolicyWarmStatus::Resting {
            retry_at_ms: 10_000,
            attempts: 1,
        }
    );
    assert_eq!(resting.due_at_ms(), Some(10_000));
    assert_eq!(
        resting.next(OrgPolicyWarmEvent::Started { pass: 2 }),
        OrgPolicyWarmStatus::Warming {
            pass: 2,
            again: false,
            attempts: 1,
        }
    );
    assert_eq!(
        resting.next(OrgPolicyWarmEvent::Changed),
        OrgPolicyWarmStatus::Due
    );
    assert_eq!(
        resting.next(OrgPolicyWarmEvent::Cleared),
        OrgPolicyWarmStatus::Idle
    );
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Interrupted { pass: 1 }),
        OrgPolicyWarmStatus::Due
    );
}

#[test]
fn warmer_controller_backoff_grows_and_rejects_stale_passes() {
    let mut warmer = ActiveOrgPolicyWarmer::default();
    warmer.want("org-a");
    assert_eq!(warmer.next_due(|_| true), Some(("org-a", 0)));

    // Retry 1: 10s; Retry 2: 20s; Retry 3: 40s; Retry 4: capped at 60s.
    for (now_ms, expected_due) in [
        (1_000, 11_000),
        (11_000, 31_000),
        (31_000, 71_000),
        (71_000, 131_000),
    ] {
        let pass = warmer.start();
        assert!(warmer.finish("org-a", pass, &PolicyWarmOutcome::Retry, now_ms));
        assert_eq!(warmer.next_due(|_| true), Some(("org-a", expected_due)));
    }

    // Stale pass finishing after start_over must be ignored without marking settled.
    let stale_pass = warmer.start();
    warmer.start_over("org-a");
    assert_eq!(warmer.next_due(|_| true), Some(("org-a", 0)));
    assert!(!warmer.finish(
        "org-a",
        stale_pass,
        &PolicyWarmOutcome::Settled {
            org_state_hash: Some("stale-hash".to_owned()),
            want_group_names: true,
        },
        140_000,
    ));
    assert!(!warmer.is_settled("org-a", "stale-hash"));
    assert_eq!(warmer.next_due(|_| true), Some(("org-a", 0)));

    // Switching target clears settlement and resets to Due immediately.
    warmer.want("org-b");
    assert_eq!(warmer.next_due(|_| true), Some(("org-b", 0)));

    // Stale pass from org-a cannot finish org-b.
    let pass_b = warmer.start();
    assert!(!warmer.finish(
        "org-a",
        stale_pass,
        &PolicyWarmOutcome::Settled {
            org_state_hash: Some("h1".to_owned()),
            want_group_names: false,
        },
        150_000,
    ));
    assert_eq!(
        warmer.status,
        OrgPolicyWarmStatus::Warming {
            pass: pass_b,
            again: false,
            attempts: 0,
        }
    );

    assert!(warmer.finish(
        "org-b",
        pass_b,
        &PolicyWarmOutcome::Settled {
            org_state_hash: Some("h2".to_owned()),
            want_group_names: false,
        },
        150_000,
    ));
    assert_eq!(warmer.next_due(|_| true), None);
    assert!(warmer.is_settled("org-b", "h2"));
    assert!(!warmer.is_settled("org-b", "h3"));

    // Pre-flight rest transitions into exponential backoff instead of Idle.
    warmer.want("org-b");
    warmer.rest("org-b", 200_000);
    assert_eq!(warmer.next_due(|_| true), Some(("org-b", 210_000)));
}

fn acknowledged_runtime(org_id: &str) -> WasmSyncRuntime {
    let mut rt = WasmSyncRuntime::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "documents".to_owned(),
        user_id: "user-1".to_owned(),
        device_id: "dev-1".to_owned(),
    });
    rt.engine
        .set_session(SessionContext {
            user_id: "user-1".to_owned(),
            token: "tok-1".to_owned(),
            issued_at_ms: 1_000,
            login_ws_ticket: None,
        })
        .unwrap();
    rt.engine.load_organization_pauses(
        tearleads_core::canonical::StringSet::new(),
        tearleads_core::canonical::StringMap::new(),
    );
    rt.executor = Some(DefaultSyncLaneExecutor::new(
        ContainerMutationAuthor {
            organization_id: org_id.to_owned(),
            signer_user_id: "user-1".to_owned(),
            signer_device_id: "dev-1".to_owned(),
            signer_public_key: Vec::new(),
            signer_secret_key: Zeroizing::new(Vec::new()),
        },
        CallerUnwrapKeys::default(),
        "documents".to_owned(),
        1_u64,
    ));
    let mut ws = EffectWebSocketPort::new(WebSocketState::Closed);
    rt.engine
        .realtime_mut()
        .connect_with_ticket("https://api.tearleads.test", "tkt-1", &mut ws, 1_000)
        .unwrap();
    let mut ws = EffectWebSocketPort::new(WebSocketState::Open);
    rt.engine
        .realtime_mut()
        .on_socket_open(&mut ws, &[], true)
        .unwrap();
    let (_, open_fx) = ws.into_parts();
    let decl_id = open_fx
        .iter()
        .find_map(|fx| match fx {
            HostEffect::SendWebSocket {
                frame: WebSocketFrame::Text(text),
            } => {
                let val: Value = serde_json::from_str(text).ok()?;
                (val.get("type").and_then(Value::as_str) == Some("known_containers"))
                    .then(|| {
                        val.get("declarationId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .flatten()
            }
            _ => None,
        })
        .unwrap();
    let ack = serde_json::json!({
        "type": "known_containers_ack",
        "declarationId": decl_id,
        "containerIds": [],
    })
    .to_string();
    let mut ws = EffectWebSocketPort::new(WebSocketState::Open);
    let _ = rt
        .engine
        .realtime_mut()
        .on_ws_frame(&mut ws, &WebSocketFrame::Text(ack), &[], false)
        .unwrap();
    rt
}

#[test]
fn due_warm_with_foreground_read_in_flight_arms_no_zero_delay_timer() {
    let mut rt = acknowledged_runtime("org-1");
    assert!(rt.is_realtime_acknowledged());
    assert_eq!(rt.active_organization_id(), Some("org-1"));

    // Simulate a foreground read in flight while a warm is Due.
    let mut effects = Vec::new();
    let req_id = rt.driver.alloc_request_id();
    rt.driver.transition(
        DriverEvent::StartHttp(PendingHttpOp::RefreshOrganizationMemberships {
            request_id: req_id,
            session_user_id: Some("user-1".to_owned()),
        }),
        &mut effects,
    );
    rt.checks.org_policy_warm.want("org-1");
    assert_eq!(rt.org_policy_warm_wakeup_ms(), Some(0));
    assert!(!rt.is_shared_rotation_quiet(5_000));

    effects.clear();
    rt.reconcile_wakeup_timer(5_000, &mut effects);
    assert!(
        !effects
            .iter()
            .any(|fx| matches!(fx, HostEffect::ScheduleTimer { delay_ms: 0, .. })),
        "due warm while foreground read is in flight must never arm a 0ms timer loop: {effects:?}"
    );

    // Future Resting backoff timer (retry_at_ms > now_ms) still schedules normally.
    rt.checks.org_policy_warm.rest("org-1", 5_000);
    assert_eq!(rt.org_policy_warm_wakeup_ms(), Some(15_000));
    effects.clear();
    rt.reconcile_wakeup_timer(5_000, &mut effects);
    assert!(
        effects.iter().any(|fx| matches!(
            fx,
            HostEffect::ScheduleTimer {
                delay_ms: 10_000,
                ..
            }
        )),
        "future Resting backoff must arm its 10s retry timer: {effects:?}"
    );
}
