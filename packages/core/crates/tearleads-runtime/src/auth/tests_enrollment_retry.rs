#![allow(clippy::panic)]

use serde_json::json;
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, save_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::{RootKeyMaterial, USER_DEVICE_STATE_CONFLICT_CODE};
use tearleads_engine::sync::SyncError;
use zeroize::Zeroizing;

use super::*;
use crate::auth::commands_remote_auth_enroll::tests::{
    CHANGE, CROWDED, Fault, KEYS, LIST, NOTHING, World,
};
use crate::auth::commands_remote_auth_enroll::{
    LOGIN_ENROLLMENT_TIMEOUT_MS, is_retryable_enrollment_error,
};
use crate::test_host::{last_remote_workflow_result, sync_on_timer_proto};

fn open(now_ms: u64) -> EnrollmentRetryEvent {
    EnrollmentRetryEvent::SignedIn(SignInEnrollment::Open {
        enrollment: Box::new(OpenEnrollment {
            user_id: "u-1".to_owned(),
            root_keys: RootKeyMaterial {
                signing_public_key: Vec::new(),
                signing_secret_key: Zeroizing::default(),
                recovery_public_key: Vec::new(),
                recovery_secret_key: Zeroizing::default(),
            },
            descriptor: None,
        }),
        now_ms,
    })
}

/// Fails the try in flight or the one that is due, and returns how long it waits then.
fn fail(retry: &mut EnrollmentRetry, failure: RenewalFailure) -> Option<u64> {
    retry.apply(EnrollmentRetryEvent::Started { workflow_id: 7 });
    assert_eq!(retry.in_flight_workflow_id(), Some(7));
    retry.apply(EnrollmentRetryEvent::Failed {
        failure,
        now_ms: 1_000,
    });
    retry.due_at_ms().map(|at_ms| at_ms - 1_000)
}

#[test]
fn temporary_failures_are_repeated_without_end_and_ever_more_rarely() {
    let mut retry = EnrollmentRetry::Idle;
    retry.apply(open(1_000));
    assert_eq!(retry.due_at_ms(), Some(6_000));
    let waits: Vec<_> = (0..9)
        .map(|_| fail(&mut retry, RenewalFailure::Temporary).unwrap_or_default() / 1_000)
        .collect();
    assert_eq!(waits, [10, 20, 40, 80, 160, 320, 600, 600, 600]);
}

#[test]
fn other_failures_end_the_tries() {
    let mut retry = EnrollmentRetry::Idle;
    retry.apply(open(0));
    assert_eq!(fail(&mut retry, RenewalFailure::Unclear), Some(10_000));
    assert_eq!(fail(&mut retry, RenewalFailure::Unclear), Some(20_000));
    assert_eq!(fail(&mut retry, RenewalFailure::Unclear), None);

    retry.apply(open(0));
    assert_eq!(fail(&mut retry, RenewalFailure::Final), None);
}

#[test]
fn another_sign_in_takes_the_place_of_an_open_enrollment() {
    for ended in [SignInEnrollment::Settled, SignInEnrollment::Refused] {
        let mut retry = EnrollmentRetry::Idle;
        retry.apply(open(0));
        retry.apply(EnrollmentRetryEvent::SignedIn(ended));
        assert!(matches!(retry, EnrollmentRetry::Idle));
    }
}

#[test]
fn transition_covers_interrupted_retry_now_ended_handed_to_and_ignored_events() {
    let mut retry = EnrollmentRetry::Idle;
    // Ignored events in Idle stay Idle.
    for ev in [
        EnrollmentRetryEvent::Started { workflow_id: 1 },
        EnrollmentRetryEvent::Interrupted,
        EnrollmentRetryEvent::RetryNow,
        EnrollmentRetryEvent::Ended,
        EnrollmentRetryEvent::Failed {
            failure: RenewalFailure::Temporary,
            now_ms: 100,
        },
    ] {
        retry.apply(ev);
        assert!(matches!(retry, EnrollmentRetry::Idle));
    }

    // RetryNow in Waiting makes it due immediately; Interrupted in Waiting is ignored.
    retry.apply(open(1_000));
    retry.apply(EnrollmentRetryEvent::Interrupted);
    assert_eq!(retry.due_at_ms(), Some(6_000));
    retry.apply(EnrollmentRetryEvent::RetryNow);
    assert_eq!(retry.due_at_ms(), Some(0));

    // Sending -> Interrupted returns to Waiting due immediately; RetryNow while Sending is ignored.
    retry.apply(EnrollmentRetryEvent::Started { workflow_id: 9 });
    retry.apply(EnrollmentRetryEvent::RetryNow);
    assert_eq!(retry.in_flight_workflow_id(), Some(9));
    retry.apply(EnrollmentRetryEvent::Interrupted);
    assert_eq!(retry.due_at_ms(), Some(0));

    // handed_to moves only for the same user, interrupting Sending first.
    retry.apply(EnrollmentRetryEvent::Started { workflow_id: 10 });
    assert!(matches!(retry.handed_to("other"), EnrollmentRetry::Idle));
    assert_eq!(retry.due_at_ms(), Some(0));
    let moved = retry.handed_to("u-1");
    assert_eq!(moved.due_at_ms(), Some(0));
    assert!(matches!(retry, EnrollmentRetry::Idle));

    // Ended clears Waiting and Sending.
    let mut sent = moved;
    sent.apply(EnrollmentRetryEvent::Started { workflow_id: 11 });
    sent.apply(EnrollmentRetryEvent::Ended);
    assert!(matches!(sent, EnrollmentRetry::Idle));
}

#[test]
fn retryable_enrollment_error_predicate_fails_closed() {
    let http = |status: u16, code: Option<&str>| {
        SyncError::http_status(
            status,
            code.map(str::to_owned),
            "err".to_owned(),
            None,
            None,
        )
    };
    for yes in crate::tests_storage_full::retryable_local_sync_errors()
        .into_iter()
        .chain([
            http(408, None),
            http(429, Some("rate_limited")),
            http(500, None),
            http(503, None),
            http(409, Some(USER_DEVICE_STATE_CONFLICT_CODE)),
        ])
    {
        assert!(is_retryable_enrollment_error(&yes), "{yes}");
    }
    for no in [
        http(400, None),
        http(401, None),
        http(402, None),
        http(403, None),
        http(404, None),
        http(409, Some("other_conflict")),
        http(409, None),
        http(422, None),
        http(429, Some("two_factor_rate_limited")),
        SyncError::AccountSuspended("suspended".to_owned()),
        SyncError::two_factor_required("two_factor_required".to_owned(), "2fa".to_owned(), None),
        SyncError::Repo(RepoError::rollback_detected("dev".to_owned(), 2, 1)),
        SyncError::Repo(RepoError::equivocation_detected(
            "dev".to_owned(),
            "eq".to_owned(),
        )),
        SyncError::Repo(RepoError::ownership_mismatch(
            "dev".to_owned(),
            "o1".to_owned(),
            "o2".to_owned(),
        )),
        SyncError::Protocol("bad payload".to_owned()),
    ] {
        assert!(!is_retryable_enrollment_error(&no), "{no}");
    }
}

#[test]
fn enrollment_http_classifier_handles_conflicts_refusals_and_2xx_verification_errors() {
    let resp = |status: u16, body: &str| {
        Ok(HttpResponse {
            status,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: body.as_bytes().to_vec(),
        })
    };
    assert_eq!(
        classify_enrollment_http(&resp(
            409,
            r#"{"code":"user_device_state_conflict","error":"stale"}"#
        )),
        Some(RenewalFailure::Temporary)
    );
    assert_eq!(
        classify_enrollment_http(&resp(409, r#"{"code":"device_limit_reached"}"#)),
        Some(RenewalFailure::Final)
    );
    for status in [400, 401, 402, 403, 404, 422] {
        assert_eq!(
            classify_enrollment_http(&resp(status, r#"{"error":"no"}"#)),
            Some(RenewalFailure::Final),
            "status {status}"
        );
    }
    assert_eq!(
        classify_enrollment_http(&resp(429, r#"{"code":"two_factor_rate_limited"}"#)),
        Some(RenewalFailure::Final)
    );
    assert_eq!(
        classify_enrollment_http(&resp(429, r#"{"code":"rate_limited"}"#)),
        Some(RenewalFailure::Temporary)
    );
    assert_eq!(
        classify_enrollment_http(&resp(503, r#"{"error":"down"}"#)),
        Some(RenewalFailure::Temporary)
    );
    // 200 OK whose workflow fails verification is Final; storage busy is Temporary; tape abort is Unclear.
    let ok_http = classify_enrollment_http(&resp(200, r#"{"links":[]}"#));
    assert_eq!(ok_http, None);
    assert_eq!(
        classify_enrollment_failure(
            ok_http,
            &json!({ "ok": false, "error": "storage busy: database is locked" })
        ),
        RenewalFailure::Temporary
    );
    assert_eq!(
        classify_enrollment_failure(ok_http, &json!({ "ok": false, "error": "empty chain" })),
        RenewalFailure::Final
    );
    assert_eq!(
        classify_enrollment_failure(
            ok_http,
            &json!({ "ok": false, "error": "remote workflow aborted because local state changed" })
        ),
        RenewalFailure::Unclear
    );
}

#[test]
fn failed_key_read_before_put_leaves_no_pending_keys_and_keeps_removed_row() {
    // 403 on GET /auth/device-state/keys leaves no Pending row and does not retry.
    let mut world = World::new();
    let done = world.sign_in(Some((KEYS, Fault::Answer(403))));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(world.stored(), None);
    assert!(!world.is_open());

    // 503 on GET /auth/device-state/keys leaves no Pending row yet, arms retry, and succeeds later.
    let mut retry_world = World::new();
    let done = retry_world.sign_in(Some((KEYS, Fault::Answer(503))));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(retry_world.stored(), None);
    assert!(retry_world.is_open());
    let _ = retry_world.wait(5_000, None);
    retry_world.expect_added();

    // A Removed install doing an explicit challenge sign-in keeps its Removed row if /keys fails.
    let mut removed = World::new();
    let _ = removed.sign_in(None);
    removed.expect_added();
    removed.remove_laptop();
    let _ = removed.sign_in(None);
    assert_eq!(removed.stored(), Some(DeviceEnrollmentStatus::Removed));
    let mut challenge_offer = removed.offer();
    challenge_offer["challengeHex"] = json!("b".repeat(64));
    let started = removed.call("remoteAuthWorkflow", &challenge_offer);
    let done = removed.run(started, Some((KEYS, Fault::Answer(403))));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(removed.stored(), Some(DeviceEnrollmentStatus::Removed));
    assert!(!removed.is_open());
}

#[test]
fn initial_non_conflict_refusals_do_not_arm_enrollment_retry() {
    for fault in [
        Fault::Answer(400),
        Fault::Answer(401),
        Fault::Answer(422),
        Fault::Code(409, "device_limit_reached"),
        Fault::Code(429, "two_factor_rate_limited"),
    ] {
        let mut world = World::new();
        let done = world.sign_in(Some((CHANGE, fault)));
        assert_eq!(done.result["ok"], true, "{}", done.result);
        assert_eq!(world.stored(), None);
        assert!(!world.is_open());
    }
}

#[test]
fn conflict_retries_beyond_three_while_permanent_retry_failures_stop_immediately() {
    // 409 user_device_state_conflict is Temporary, so retries continue past 3 attempts.
    let mut world = World::new();
    let conflict = Some((CHANGE, Fault::Code(409, USER_DEVICE_STATE_CONFLICT_CODE)));
    let _ = world.sign_in(Some((LIST, Fault::Answer(503))));
    for wait in [5_000, 10_000, 20_000, 40_000] {
        let _ = world.wait(wait, conflict);
        assert!(world.is_open(), "conflict should stay retryable at {wait}");
    }
    let _ = world.wait(80_000, None);
    world.expect_added();

    // Permanent client refusals and invalid 200 OK bodies during retry stop on the first attempt.
    for (path, fault) in [
        (CHANGE, Fault::Answer(400)),
        (CHANGE, Fault::Answer(422)),
        (CHANGE, Fault::Code(409, "device_limit_reached")),
        (LIST, Fault::Body(200, r#"{"links":[]}"#)),
    ] {
        let mut stopped = World::new();
        let _ = stopped.sign_in(Some((LIST, Fault::Answer(503))));
        assert!(stopped.is_open());
        let _ = stopped.wait(5_000, Some((path, fault)));
        assert!(!stopped.is_open(), "should give up immediately on {path}");
        assert_eq!(stopped.wait(86_400_000, None).paths, NOTHING);
    }
}

#[test]
fn never_adds_a_device_again_that_was_found_to_be_removed_meanwhile() {
    let mut world = World::new();
    let done = world.sign_in(Some((CHANGE, Fault::Lost)));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(world.stored(), Some(DeviceEnrollmentStatus::Pending));
    assert!(world.is_open());

    // Another path (e.g. another tab or read) marks the stored enrollment Removed before retry.
    let mut row =
        crate::auth::tests_remote_unanswered_enrollment::read_enrollment(&world.laptop.host)
            .unwrap_or_else(|| panic!("expected pending enrollment"));
    row.mark_removed("2026-05-01T00:00:00.000Z");
    let mut storage = HostStoragePort::new(&world.laptop.host);
    let saved = save_user_device_enrollment(&mut storage, &row, false);
    assert!(saved.is_ok(), "save removed row: {saved:?}");
    assert_eq!(world.stored(), Some(DeviceEnrollmentStatus::Removed));

    let later = world.wait(5_000, None);
    assert_eq!(
        later.paths,
        ["/auth/logout"],
        "removed install must revoke root session and never call enroll"
    );
    assert_eq!(world.stored(), Some(DeviceEnrollmentStatus::Removed));
    assert!(!world.is_open());
    assert_eq!(later.status["sessionStanding"], "sign_in_required");
}

#[test]
fn ending_enrollment_retry_during_sending_drops_inflight_workflow() {
    let mut world = World::new();
    let _ = world.sign_in(Some((LIST, Fault::Answer(503))));
    assert!(world.is_open());

    world.laptop.host.advance_ms(5_000);
    let sending = world.call("syncStep", &json!({}));
    let req = crate::org::tests_remote_unanswered_rotation::pending(&sending)
        .unwrap_or_else(|| panic!("expected in-flight enrollment retry request: {sending}"));
    assert!(req.url.contains(LIST), "{}", req.url);

    // Live syncSetSession enforces SessionActorChanged on user switches; directly
    // ending the retry while Sending must still drop the in-flight workflow so it
    // neither holds TapeSlot::Exclusive nor emits a spurious failed lastWorkflowResult.
    world
        .laptop
        .state
        .require_sync_mut()
        .unwrap_or_else(|err| panic!("sync runtime missing: {err:?}"))
        .end_enrollment_retry();
    assert!(!world.is_open());
    let after = crate::test_host::sync_status_proto(&world.laptop.host, &mut world.laptop.state);
    assert_eq!(after.pending_http_request_id, None, "{after:?}");

    let late = crate::auth::tests_remote_auth_ops::deliver_json(
        &world.laptop.host,
        &mut world.laptop.state,
        req.id,
        401,
        &json!({ "error": "unauthorized" }),
    );
    assert!(
        late["lastWorkflowResult"].is_null(),
        "dropped retry must not emit spurious lastWorkflowResult: {late}"
    );
}

#[test]
fn failed_subsequent_sign_in_clears_prior_open_enrollment() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    assert!(world.is_open());
    world.remove_laptop();

    let done = world.sign_in(None);
    assert_eq!(done.result["ok"], false, "{}", done.result);
    assert_eq!(done.result["errorCode"], "device_removed");
    assert!(
        !world.is_open(),
        "failed sign-in after authenticating must clear prior OpenEnrollment"
    );
}

fn track_timer(timer: &mut Option<u64>, status: &Value) {
    let Some(effects) = status["effects"].as_array() else {
        return;
    };
    for effect in effects {
        match effect["type"].as_str() {
            Some("scheduleTimer") => *timer = effect["timerId"].as_u64(),
            Some("cancelTimer") => *timer = None,
            _ => {}
        }
    }
}

fn sign_in_until(world: &mut World, stop_at: &str) -> (Value, Option<u64>) {
    let mut timer = None;
    let mut status = world.start_sign_in();
    track_timer(&mut timer, &status);
    while let Some(req) = crate::org::tests_remote_unanswered_rotation::pending(&status) {
        let path = req.url.trim_start_matches("https://api.tearleads.test");
        if path == stop_at || (stop_at.ends_with('/') && path.starts_with(stop_at)) {
            return (status, timer);
        }
        status = world.answer(&status, req.id);
        track_timer(&mut timer, &status);
    }
    panic!("never reached {stop_at}");
}

#[test]
fn going_offline_during_login_enrollment_keeps_session_and_retries_when_online() {
    for path in [LIST, CHANGE] {
        let mut world = World::new();
        let (pending_status, _) = sign_in_until(&mut world, path);
        assert!(crate::org::tests_remote_unanswered_rotation::pending(&pending_status).is_some());

        let offline = crate::test_host::sync_set_online_proto(
            &world.laptop.host,
            &mut world.laptop.state,
            false,
        );
        assert!(last_remote_workflow_result(&offline).ok, "{offline:?}");
        assert!(offline.authenticated, "{offline:?}");
        assert!(world.is_open(), "enrollment retry must be armed for {path}");

        let online = crate::test_host::sync_set_online_proto(
            &world.laptop.host,
            &mut world.laptop.state,
            true,
        );
        world.drain_proto(&online, None);
        world.expect_added();
    }
}

#[test]
fn stalled_login_enrollment_times_out_keeping_session_and_retries() {
    for path in [LIST, CHANGE] {
        let mut world = World::new();
        let (stalled, timer_id) = sign_in_until(&mut world, path);
        let req = crate::org::tests_remote_unanswered_rotation::pending(&stalled)
            .unwrap_or_else(|| panic!("expected pending {path}: {stalled}"));
        let timer_id =
            timer_id.unwrap_or_else(|| panic!("expected armed timer for {path}: {stalled}"));

        world.laptop.host.advance_ms(LOGIN_ENROLLMENT_TIMEOUT_MS);
        let settled = sync_on_timer_proto(&world.laptop.host, &mut world.laptop.state, timer_id);
        assert!(last_remote_workflow_result(&settled).ok, "{settled:?}");
        assert!(settled.authenticated, "{settled:?}");
        assert!(world.is_open(), "enrollment retry must be armed for {path}");

        let late = crate::auth::tests_remote_auth_ops::deliver_json(
            &world.laptop.host,
            &mut world.laptop.state,
            req.id,
            500,
            &json!({ "error": "late" }),
        );
        assert!(late["lastWorkflowResult"].is_null(), "{late}");

        // Drain any background crawl emitted when the session installed, then let retry run.
        world.drain_proto(&settled, CROWDED);
        let _ = world.wait(5_000, CROWDED);
        world.expect_added();
    }
}
