#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::canonical::StringMap;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    MAX_CHECKPOINT_AGE_SECONDS, MAX_WITNESS_LAG_SECONDS, TransparencyFreshnessStatus,
    TransparencyProofEnvelope, TransparencyVerificationPolicy,
};

use crate::backup::IncidentRecordingOutcome;
use crate::sync::step_projection_checkpoints::{
    keying_incident_code, record_keying_security_incident,
};
use crate::transparency::{
    CapturedTransparencyPins, TransparencyEnforcementError, TransparencyEnforcementOutcome,
    TransparencyIncidentReport, capture_all_manifest_transparency_pins,
    enforce_transparency_proof_with_commit,
};
use crate::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, enforce_single, make_ctx, make_manifest, open_db, user_leaf,
};

#[test]
fn concurrent_pin_advance_has_zero_false_incidents_while_concurrent_fork_records_equivocation() {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(
        GLOBAL_LOG,
        [0x14u8; 32],
        "w1.tearleads.com/v1",
        [0x24u8; 32],
    );
    let l0 = user_leaf("u0", 20);
    let l1 = user_leaf("u1", 21);
    let l2 = user_leaf("u2", 22);
    fx.append(&l0);
    fx.append(&l1);
    fx.append(&l2);
    let manifest = make_manifest(&fx, None);
    let default_policy = TransparencyVerificationPolicy::default();

    // Seed durable pin at (1, 1).
    let cap0 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b1 = fx.bundle((1, 1), (0, 0), 1_000, &[0], 1);
    assert!(matches!(
        enforce_single(&mut db, &manifest, &cap0, b1, &l0, default_policy, 1_050).unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));

    // Request A and Request B both capture (1, 1); Request B commits (3, 3) first.
    let stale_cap_a = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b3 = fx.bundle((3, 3), (1, 1), 1_100, &[2], 3);
    assert!(matches!(
        enforce_single(
            &mut db,
            &manifest,
            &stale_cap_a,
            b3,
            &l2,
            default_policy,
            1_150
        )
        .unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));

    // Request A arrives with honest (2, 2) -> ConcurrentPinAdvance, ZERO incidents.
    let b2 = fx.bundle((2, 2), (1, 1), 1_080, &[1], 2);
    assert_eq!(
        enforce_single(
            &mut db,
            &manifest,
            &stale_cap_a,
            b2,
            &l1,
            default_policy,
            1_160
        )
        .unwrap(),
        TransparencyEnforcementOutcome::ConcurrentPinAdvance {
            moved_log_ids: vec![GLOBAL_LOG.to_owned()],
        }
    );
    assert_eq!(list_security_incidents(&mut db, 10).unwrap(), []);

    // Request C with stale cap (1, 1) receives FORKED treeSize=3 against durable pin 3 ->
    // MUST report SecurityViolation(Equivocation) and persist a security incident.
    let mut fork3 = fx.bundle((3, 2), (1, 1), 1_100, &[2], 3);
    fork3.current_checkpoint = fx.checkpoint(3, Some(encode_lower_hex(&[0xdd; 32])), None);
    let TransparencyEnforcementError::SecurityViolation { incident, .. } = enforce_single(
        &mut db,
        &manifest,
        &stale_cap_a,
        fork3,
        &l2,
        default_policy,
        1_170,
    )
    .unwrap_err() else {
        panic!("expected SecurityViolation when concurrent response forks durable pin");
    };
    assert_eq!(incident.code, KeyingVerificationCode::Equivocation);
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 1);
}

#[test]
fn freshness_degrades_expires_without_false_incidents_and_recovers_on_witness_catchup() {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(
        GLOBAL_LOG,
        [0x15u8; 32],
        "w1.tearleads.com/v1",
        [0x25u8; 32],
    );
    let l0 = user_leaf("u0", 30);
    let l1 = user_leaf("u1", 31);
    let l2 = user_leaf("u2", 32);
    fx.append(&l0);
    fx.append(&l1);
    fx.append(&l2);
    let manifest = make_manifest(&fx, None);
    let default_policy = TransparencyVerificationPolicy::default();

    // t=1000: seen=2, wit=1 -> Fresh; queues unwitnessed (2, 1000).
    let cap0 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b0 = fx.bundle((2, 1), (0, 0), 1_000, &[1], 2);
    assert!(matches!(
        enforce_single(&mut db, &manifest, &cap0, b0, &l1, default_policy, 1_000).unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));

    // t=1000+15m+10s: quiet-log re-cosign -> Degraded warning.
    let t_deg = 1_000 + MAX_WITNESS_LAG_SECONDS + 10;
    let cap1 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b_deg = fx.bundle((2, 1), (2, 1), t_deg - 10, &[1], 2);
    let TransparencyEnforcementOutcome::Committed { verified, .. } =
        enforce_single(&mut db, &manifest, &cap1, b_deg, &l1, default_policy, t_deg).unwrap()
    else {
        panic!("expected Degraded Committed");
    };
    assert_eq!(verified.degraded_log_ids, vec![GLOBAL_LOG.to_owned()]);
    assert!(matches!(
        verified.freshness.get(GLOBAL_LOG),
        Some(TransparencyFreshnessStatus::Degraded { .. })
    ));

    // t=1000+24h+10s: newer verified seen=3, wit=1 while expired -> refuses caller commit
    // (`on_verified` MUST NOT run), records ZERO false incidents, AND durably pins seen=3
    // so a later rollback to seen=2 is detected!
    let t_exp = 1_000 + MAX_CHECKPOINT_AGE_SECONDS + 10;
    let cap2 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let env_exp = TransparencyProofEnvelope {
        logs: vec![fx.bundle((3, 1), (2, 1), t_exp - 10, &[2], 3)],
    };
    let ctx_exp = make_ctx(
        &manifest,
        &cap2,
        &env_exp,
        std::slice::from_ref(&l2),
        default_policy,
        t_exp,
    );
    let mut caller_ran = false;
    assert!(matches!(
        enforce_transparency_proof_with_commit(&mut db, &ctx_exp, |_, _| {
            caller_ran = true;
            Ok(())
        })
        .unwrap_err(),
        TransparencyEnforcementError::FreshnessExpired { .. }
    ));
    assert!(!caller_ran);
    assert_eq!(list_security_incidents(&mut db, 10).unwrap(), []);
    let pinned_after_exp = get_transparency_log_pin(&mut db, GLOBAL_LOG)
        .unwrap()
        .unwrap();
    assert_eq!(
        pinned_after_exp.latest_seen_checkpoint.unsigned.tree_size,
        3
    );

    // Witness catches up to 3: queue prunes and strict_witnessed policy succeeds as Fresh!
    let cap3 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b_catchup = fx.bundle((3, 3), (3, 1), t_exp, &[2], 3);
    let TransparencyEnforcementOutcome::Committed {
        verified: caught, ..
    } = enforce_single(
        &mut db,
        &manifest,
        &cap3,
        b_catchup,
        &l2,
        TransparencyVerificationPolicy::strict_witnessed(),
        t_exp + 5,
    )
    .unwrap()
    else {
        panic!("expected Committed after witness catch-up");
    };
    assert_eq!(caught.degraded_log_ids, Vec::<String>::new());
    let pin = get_transparency_log_pin(&mut db, GLOBAL_LOG)
        .unwrap()
        .unwrap();
    assert_eq!(pin.unwitnessed_checkpoints.entries(), []);
}

#[test]
fn uncaptured_log_refuses_explicitly_and_corrupt_durable_pin_marks_incident_evidence() {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(
        GLOBAL_LOG,
        [0x16u8; 32],
        "w1.tearleads.com/v1",
        [0x26u8; 32],
    );
    let l0 = user_leaf("u0", 40);
    let l1 = user_leaf("u1", 41);
    fx.append(&l0);
    fx.append(&l1);
    let manifest = make_manifest(&fx, None);
    let default_policy = TransparencyVerificationPolicy::default();

    // Passing empty CapturedTransparencyPins refuses with UncapturedLog (never infinite CAS loop).
    let b1 = fx.bundle((1, 1), (0, 0), 1_000, &[0], 1);
    let err = enforce_single(
        &mut db,
        &manifest,
        &CapturedTransparencyPins::default(),
        b1,
        &l0,
        default_policy,
        1_050,
    )
    .unwrap_err();
    assert!(matches!(
        err,
        TransparencyEnforcementError::UncapturedLog { ref log_id } if log_id == GLOBAL_LOG
    ));

    // Seed valid pin at (2, 2), capture it, corrupt durable SQLite row, then send rollback ->
    // incident evidence MUST surface `durablePinReadError` instead of hiding it.
    let cap0 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b2 = fx.bundle((2, 2), (0, 0), 1_000, &[0, 1], 2);
    assert!(matches!(
        enforce_single(&mut db, &manifest, &cap0, b2, &l0, default_policy, 1_050).unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));
    let cap2 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "transparency_log_pins" SET "latest_seen_checkpoint_json" = '{corrupt' WHERE "log_id" = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(GLOBAL_LOG.to_owned())],
        })
        .unwrap();
    let rb = fx.bundle((1, 1), (0, 0), 1_100, &[0], 1);
    let TransparencyEnforcementError::SecurityViolation { incident, .. } =
        enforce_single(&mut db, &manifest, &cap2, rb, &l0, default_policy, 1_150).unwrap_err()
    else {
        panic!("expected SecurityViolation on rollback with corrupt durable row");
    };
    assert_eq!(
        incident
            .evidence_hashes
            .get("durablePinReadStatus")
            .map(String::as_str),
        Some("corrupt_or_unreadable")
    );
    assert!(
        incident
            .evidence_hashes
            .contains_key("candidateSeenSignatureSha256")
    );
    assert!(
        incident
            .evidence_hashes
            .contains_key("candidateSeenIssuedAt")
    );
}

#[test]
fn converted_transparency_sync_errors_do_not_trigger_duplicate_or_false_incidents() {
    let mut db = open_db();
    let errors = [
        TransparencyEnforcementError::SecurityViolation {
            refusal: KeyingRefusal::verification(KeyingVerificationCode::Rollback, "rollback"),
            incident: Box::new(TransparencyIncidentReport {
                log_id: GLOBAL_LOG.to_owned(),
                code: KeyingVerificationCode::Rollback,
                evidence_hashes: StringMap::new(),
                incident_recording: IncidentRecordingOutcome::NotRetained,
            }),
        },
        TransparencyEnforcementError::FreshnessExpired {
            log_id: GLOBAL_LOG.to_owned(),
            effective_lag_seconds: MAX_CHECKPOINT_AGE_SECONDS + 10,
            quorum_age_seconds: MAX_CHECKPOINT_AGE_SECONDS + 10,
            unwitnessed_age_seconds: None,
        },
        TransparencyEnforcementError::Refused(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "missing witness quorum",
        )),
        TransparencyEnforcementError::UncapturedLog {
            log_id: GLOBAL_LOG.to_owned(),
        },
    ];

    for err in errors {
        let sync_err = err.into_sync_error();
        assert_eq!(keying_incident_code(&sync_err), None);
        record_keying_security_incident(
            &mut db,
            Some("https://api.tearleads.test"),
            "sync.test",
            "unknown",
            Some(GLOBAL_LOG),
            None,
            &sync_err,
            "2026-12-29T12:00:00.000Z",
        );
    }
    assert_eq!(list_security_incidents(&mut db, 10).unwrap(), []);
}
