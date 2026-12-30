#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::json;
use tearleads_client::ports::{HttpHeader, HttpResponse, PortError};
use tearleads_engine::sync::SyncError;

use super::*;
use crate::auth::commands_remote_auth_parse::OwnedDeviceActor;
use crate::auth::commands_remote_auth_removal::is_retryable_rotation_error;
use crate::remote::remote_tape_codec::encode_sync_error_payload;

const PERSONAL_ORG: &str = "org-personal";

fn sample_target(user_id: &str) -> Box<OpenPersonalOrgRotation> {
    Box::new(OpenPersonalOrgRotation {
        user_id: user_id.to_owned(),
        organization_id: PERSONAL_ORG.to_owned(),
        root_signing_public_key: vec![1; 4],
        root_recovery_public_key: vec![2; 4],
        actor: OwnedDeviceActor::EnrolledDevice,
    })
}

fn fail_retry(retry: &mut PersonalOrgRotationRetry, failure: RenewalFailure) -> Option<u64> {
    retry.apply(PersonalOrgRotationEvent::Started {
        target: sample_target("u-1"),
        workflow_id: 7,
    });
    assert_eq!(retry.in_flight_workflow_id(), Some(7));
    retry.apply(PersonalOrgRotationEvent::Failed {
        failure,
        now_ms: 1_000,
    });
    retry.waiting_at_ms().map(|at_ms| at_ms - 1_000)
}

#[test]
fn temporary_rotation_failures_back_off_to_thirty_minutes_without_giving_up() {
    let mut retry = PersonalOrgRotationRetry::default();
    retry.apply(PersonalOrgRotationEvent::RemovalFinished(
        RemovalRotationOutcome::Open {
            rotation: sample_target("u-1"),
            now_ms: 1_000,
        },
    ));
    assert_eq!(retry.waiting_at_ms(), Some(6_000));
    let waits: Vec<_> = (0..11)
        .map(|_| fail_retry(&mut retry, RenewalFailure::Temporary).unwrap_or_default() / 1_000)
        .collect();
    assert_eq!(
        waits,
        [10, 20, 40, 80, 160, 320, 640, 1280, 1800, 1800, 1800]
    );
}

#[test]
fn final_and_repeated_unclear_rotation_failures_end_retries() {
    let mut retry = PersonalOrgRotationRetry::default();
    retry.apply(PersonalOrgRotationEvent::RemovalFinished(
        RemovalRotationOutcome::Open {
            rotation: sample_target("u-1"),
            now_ms: 0,
        },
    ));
    assert_eq!(
        fail_retry(&mut retry, RenewalFailure::Unclear),
        Some(10_000)
    );
    assert_eq!(
        fail_retry(&mut retry, RenewalFailure::Unclear),
        Some(20_000)
    );
    assert_eq!(fail_retry(&mut retry, RenewalFailure::Unclear), None);

    retry.apply(PersonalOrgRotationEvent::RemovalFinished(
        RemovalRotationOutcome::Open {
            rotation: sample_target("u-1"),
            now_ms: 0,
        },
    ));
    assert_eq!(fail_retry(&mut retry, RenewalFailure::Final), None);
}

#[test]
fn transition_covers_settled_unanswered_interrupted_retry_now_and_handover() {
    let mut retry = PersonalOrgRotationRetry::default();
    retry.apply(PersonalOrgRotationEvent::RemovalFinished(
        RemovalRotationOutcome::Settled {
            user_id: "u-1".to_owned(),
            organization_id: PERSONAL_ORG.to_owned(),
            key_epoch_count: 2,
        },
    ));
    assert_eq!(retry.waiting_at_ms(), None);
    assert_eq!(
        retry.last_checked,
        Some(("u-1".to_owned(), PERSONAL_ORG.to_owned(), 2))
    );

    retry.apply(PersonalOrgRotationEvent::UnansweredRemoval {
        target: sample_target("u-1"),
        now_ms: 500,
    });
    assert_eq!(retry.waiting_at_ms(), Some(500 + UNANSWERED_FIRST_WAIT_MS));

    retry.apply(PersonalOrgRotationEvent::RetryNow);
    assert_eq!(retry.waiting_at_ms(), Some(0));

    retry.apply(PersonalOrgRotationEvent::Started {
        target: sample_target("u-1"),
        workflow_id: 42,
    });
    assert_eq!(retry.in_flight_workflow_id(), Some(42));
    retry.apply(PersonalOrgRotationEvent::Interrupted);
    assert_eq!(retry.waiting_at_ms(), Some(0));

    // Handover keeps waiting target and last_checked only for the matching user.
    retry.apply(PersonalOrgRotationEvent::Started {
        target: sample_target("u-1"),
        workflow_id: 43,
    });
    let other = retry.handed_to("u-2");
    assert_eq!(other.waiting_at_ms(), None);
    assert_eq!(other.last_checked, None);

    // Waiting state is preserved across Interrupted + matching-user handover.
    let mut matching = PersonalOrgRotationRetry::default();
    matching.apply(PersonalOrgRotationEvent::RemovalFinished(
        RemovalRotationOutcome::Settled {
            user_id: "u-1".to_owned(),
            organization_id: PERSONAL_ORG.to_owned(),
            key_epoch_count: 2,
        },
    ));
    matching.apply(PersonalOrgRotationEvent::UnansweredRemoval {
        target: sample_target("u-1"),
        now_ms: 500,
    });
    matching.apply(PersonalOrgRotationEvent::Interrupted);
    assert_eq!(
        matching.waiting_at_ms(),
        Some(500 + UNANSWERED_FIRST_WAIT_MS)
    );
    let same = matching.handed_to("u-1");
    assert_eq!(same.waiting_at_ms(), Some(500 + UNANSWERED_FIRST_WAIT_MS));
    assert_eq!(
        same.last_checked,
        Some(("u-1".to_owned(), PERSONAL_ORG.to_owned(), 2))
    );

    let mut ended = same;
    ended.apply(PersonalOrgRotationEvent::Ended);
    assert_eq!(ended.waiting_at_ms(), None);
    assert_eq!(ended.last_checked, None);

    // LocalCheckWanted resets stale WaitingQuiet across a WebSocket drop/reconnect.
    ended.apply(PersonalOrgRotationEvent::StampLocalCheck { now_ms: 1_000 });
    assert_eq!(
        ended.due_at_ms_for(Some("u-1"), true),
        Some(1_000 + MAX_QUIET_WAIT_MS)
    );
    ended.apply(PersonalOrgRotationEvent::LocalCheckWanted);
    assert_eq!(ended.due_at_ms_for(Some("u-1"), true), None);
    ended.apply(PersonalOrgRotationEvent::StampLocalCheck { now_ms: 50_000 });
    assert_eq!(
        ended.due_at_ms_for(Some("u-1"), true),
        Some(50_000 + MAX_QUIET_WAIT_MS)
    );

    // NeedsLocalCheck arms Pending when RemoveDevice committed without a known org id.
    ended.apply(PersonalOrgRotationEvent::Skipped);
    assert_eq!(ended.due_at_ms_for(Some("u-1"), true), None);
    ended.apply(PersonalOrgRotationEvent::RemovalFinished(
        RemovalRotationOutcome::NeedsLocalCheck,
    ));
    ended.apply(PersonalOrgRotationEvent::StampLocalCheck { now_ms: 60_000 });
    assert_eq!(
        ended.due_at_ms_for(Some("u-1"), true),
        Some(60_000 + MAX_QUIET_WAIT_MS)
    );
}

#[test]
fn rotation_error_and_http_classifiers_fail_closed() {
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
            SyncError::preparation_exhausted(1, None, Some(100)),
            http(401, None),
            http(404, Some("carried_rekey_stage_not_found")),
            http(408, None),
            http(409, Some("principal_policy_conflict")),
            http(409, Some("carried_rekey_stage_limit_reached")),
            http(429, Some("rate_limited")),
            http(500, None),
            http(503, None),
        ])
    {
        assert!(is_retryable_rotation_error(&yes), "{yes}");
    }
    for no in [
        http(400, None),
        http(402, None),
        http(403, None),
        http(404, None),
        http(404, Some("container_not_found")),
        http(409, Some("carried_rekey_stage_target_mismatch")),
        http(422, None),
        http(429, Some("two_factor_rate_limited")),
        SyncError::AccountSuspended("suspended".to_owned()),
        SyncError::Protocol("bad payload".to_owned()),
    ] {
        assert!(!is_retryable_rotation_error(&no), "{no}");
    }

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
    for (status, body, expected) in [
        (409, r#"{"code":"conflict"}"#, RenewalFailure::Temporary),
        (
            409,
            r#"{"code":"carried_rekey_stage_target_mismatch"}"#,
            RenewalFailure::Final,
        ),
        (
            404,
            r#"{"code":"carried_rekey_stage_not_found"}"#,
            RenewalFailure::Temporary,
        ),
        (
            404,
            r#"{"code":"container_not_found"}"#,
            RenewalFailure::Final,
        ),
        (503, r#"{"error":"down"}"#, RenewalFailure::Temporary),
        (403, r#"{"error":"denied"}"#, RenewalFailure::Final),
    ] {
        assert_eq!(classify_rotation_http(&resp(status, body)), Some(expected));
    }
    for retryable_err in [
        SyncError::preparation_exhausted(3, None, Some(250)),
        SyncError::RecipientBehind(
            tearleads_engine::sync::recipient_checkpoints::Recipient::User("u-1".to_owned()),
        ),
        SyncError::Port(PortError::Busy("locked".to_owned())),
        SyncError::Port(PortError::StorageFull("disk full".to_owned())),
    ] {
        let encoded = encode_sync_error_payload(&retryable_err, false);
        assert_eq!(
            classify_rotation_failure(None, &encoded),
            RenewalFailure::Temporary,
            "expected Temporary for {retryable_err} ({encoded})"
        );
    }
    assert_eq!(
        classify_rotation_failure(
            None,
            &json!({ "ok": false, "error": "storage busy: locked" })
        ),
        RenewalFailure::Temporary
    );
    assert_eq!(
        classify_rotation_failure(None, &json!({ "ok": false, "error": "bad signature" })),
        RenewalFailure::Final
    );
}

#[test]
fn staged_conflict_after_delete_204_stays_temporary() {
    let delete_204 = classify_rotation_http(&Ok(HttpResponse {
        status: 204,
        headers: Vec::new(),
        body: Vec::new(),
    }));
    assert_eq!(delete_204, None);
    for (status, code, expected) in [
        (409, "carried_rekey_stage_stale", RenewalFailure::Temporary),
        (
            409,
            "carried_rekey_stage_expired",
            RenewalFailure::Temporary,
        ),
        (
            409,
            "carried_rekey_stage_incomplete",
            RenewalFailure::Temporary,
        ),
        (
            409,
            "carried_rekey_stage_not_found",
            RenewalFailure::Temporary,
        ),
        (
            409,
            "carried_rekey_stage_limit_reached",
            RenewalFailure::Temporary,
        ),
        (
            404,
            "carried_rekey_stage_not_found",
            RenewalFailure::Temporary,
        ),
        (409, "principal_policy_conflict", RenewalFailure::Temporary),
        (401, "unauthorized", RenewalFailure::Temporary),
        (408, "timeout", RenewalFailure::Temporary),
        (429, "rate_limited", RenewalFailure::Temporary),
        (503, "unavailable", RenewalFailure::Temporary),
        (429, "two_factor_rate_limited", RenewalFailure::Final),
        (
            409,
            "carried_rekey_stage_target_mismatch",
            RenewalFailure::Final,
        ),
        (403, "carried_rekey_stage_stale", RenewalFailure::Final),
    ] {
        let err =
            SyncError::http_status(status, Some(code.to_owned()), "err".to_owned(), None, None);
        let encoded = encode_sync_error_payload(&err, false);
        assert_eq!(
            classify_rotation_failure(delete_204, &encoded),
            expected,
            "unexpected classification for {status} {code} ({encoded})"
        );
    }

    let net_encoded = encode_sync_error_payload(
        &SyncError::Port(PortError::Network("reset".to_owned())),
        false,
    );
    assert_eq!(
        classify_rotation_failure(delete_204, &net_encoded),
        RenewalFailure::Temporary,
        "network error followed by delete 204 must stay Temporary ({net_encoded})"
    );
}

#[test]
fn primary_payload_overrides_cleanup_delete_http_status() {
    let del = |status: u16, body: &[u8]| {
        classify_rotation_http(&Ok(HttpResponse {
            status,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: body.to_vec(),
        }))
    };
    let delete_404 = del(404, br#"{"code":"carried_rekey_stage_not_found"}"#);
    let delete_403 = del(403, b"{}");
    let delete_503 = del(503, b"{}");
    assert_eq!(delete_404, Some(RenewalFailure::Temporary));
    assert_eq!(delete_403, Some(RenewalFailure::Final));
    assert_eq!(delete_503, Some(RenewalFailure::Temporary));

    let enc = |status: u16, code: &str| {
        encode_sync_error_payload(
            &SyncError::http_status(status, Some(code.to_owned()), "err".to_owned(), None, None),
            false,
        )
    };
    for (http_fail, payload, expected) in [
        (delete_404, enc(403, "forbidden"), RenewalFailure::Final),
        (
            delete_404,
            enc(409, "carried_rekey_stage_target_mismatch"),
            RenewalFailure::Final,
        ),
        (delete_503, enc(403, "forbidden"), RenewalFailure::Final),
        (
            delete_403,
            enc(409, "carried_rekey_stage_stale"),
            RenewalFailure::Temporary,
        ),
    ] {
        assert_eq!(classify_rotation_failure(http_fail, &payload), expected);
    }

    for may_commit in [false, true] {
        let diverged = crate::remote::remote_tape_codec::encode_diverged_result(
            "auth",
            "rotatePersonalOrg",
            None,
            "remote workflow aborted: local state changed between HTTP steps",
            may_commit,
        );
        assert_eq!(
            classify_rotation_failure(None, &diverged),
            RenewalFailure::Unclear,
            "replay divergence must remain Unclear ({diverged})"
        );
        assert_eq!(
            classify_rotation_failure(delete_403, &diverged),
            RenewalFailure::Unclear
        );
    }
}
