//! Tape-replay tests for swallowed transparency failures (witness freshness
//! expiry and security violations across yields/replays), non-savepoint
//! `StepHttpPort::Answered` single-incident deduplication, and fail-closed
//! pin-preservation error surfacing (`#3771`).

use tearleads_client::ports::{HttpMethod, PortError, SqlQueryResult};

use super::*;

fn assert_single_rollback_incident(host: &NativeCallbackHost) {
    let incidents = list_security_incidents(&mut HostStoragePort::new(host), 100).unwrap();
    assert_eq!(
        (
            incidents.len(),
            incidents[0].code.as_str(),
            incidents[0].occurrence_count,
        ),
        (1, "rollback", 1)
    );
}

fn post_followup_req() -> HttpRequest {
    HttpRequest {
        method: HttpMethod::Post,
        url: format!("{RUNTIME_ORIGIN}/containers/c-1/share"),
        headers: Vec::new(),
        body: b"{}".to_vec(),
    }
}

fn run_swallowed_step_then_post(
    env: &TapeTestEnv,
    uid: &str,
    now_iso: &str,
    completed: &mut Vec<RecordedHttpStep>,
    snaps: &mut Vec<TransparencyTapeSnapshot>,
    refused: &mut Option<SyncError>,
) -> RemoteStepOutcome {
    env.run_tape_pass(completed, snaps, true, |tx, client| {
        if let Err(err) =
            fetch_and_pin_user_identity(tx, client, uid, IdentityPinProvenance::Link, now_iso)
            && (keying_incident_code(&err).is_some() || err.is_transparency_violation())
        {
            *refused = Some(err);
        }
        // Swallowed failure carries on to a mutating follow-up request.
        client.post_json_verified(tx, "/containers/c-1/share", Some(&json!({})), true)
    })
}

#[test]
fn tape_swallowed_witness_expiry_then_yield_replays_without_divergence() {
    let (env, mut carol, leaves) = setup_seeded_savepoint_env(0x78, "u-swallow-stale", true);
    env.host.advance_ms(25 * 3_600 * 1_000);
    let stale_now_iso = format_epoch_ms_iso(env.host.now_ms());
    carol["transparencyProof"] = env.envelope(&leaves, (3, 2, 2));

    let (mut completed, mut snaps, mut refused) = (Vec::new(), Vec::new(), None);
    let RemoteStepOutcome::Yield(id_req) = run_swallowed_step_then_post(
        &env,
        "u-swallow-stale",
        &stale_now_iso,
        &mut completed,
        &mut snaps,
        &mut refused,
    ) else {
        panic!("expected initial identity Yield");
    };
    assert_eq!(known_sizes_in_req(&id_req), (2, 2));

    // Pass 2: expired witness advances monotonic pin (2 -> 3), caller swallows it
    // and yields the mutating POST; outer rollback preserves pin 3.
    completed.push(recorded_ok(&id_req, &carol, env.host.now_ms()));
    let RemoteStepOutcome::Yield(post_req) = run_swallowed_step_then_post(
        &env,
        "u-swallow-stale",
        &stale_now_iso,
        &mut completed,
        &mut snaps,
        &mut refused,
    ) else {
        panic!("expected mutating follow-up POST Yield");
    };
    assert_eq!(post_req.method, HttpMethod::Post);
    assert_eq!(log_seen_size(&env.host), 3);
    assert!(refused.is_none());

    // Pass 3: POST completes; taped FreshnessExpired replays cleanly without
    // hitting ConcurrentPinAdvance or Diverged!
    completed.push(recorded_ok(
        &post_req,
        &json!({ "ok": true }),
        env.host.now_ms(),
    ));
    let outcome = run_swallowed_step_then_post(
        &env,
        "u-swallow-stale",
        &stale_now_iso,
        &mut completed,
        &mut snaps,
        &mut refused,
    );
    assert!(
        matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. }),
        "swallowed witness expiry must replay without divergence: {outcome:?}"
    );
    assert!(!has_runtime_pin(&env.host, "u-swallow-stale"));
    assert_eq!(log_seen_size(&env.host), 3);
    assert_eq!(
        list_security_incidents(&mut HostStoragePort::new(&env.host), 100)
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn tape_swallowed_security_violation_yields_and_replays_single_durable_incident() {
    let (env, mut bob, leaves) = setup_seeded_savepoint_env(0x7C, "u-swallow-rb", false);
    bob["transparencyProof"] = env.envelope(&leaves, (1, 0, 0));

    let (mut completed, mut snaps) = (Vec::new(), Vec::new());
    let mut has_recorded_refusal = false;
    let mut refused = None;

    let RemoteStepOutcome::Yield(id_req) = run_swallowed_step_then_post(
        &env,
        "u-swallow-rb",
        &env.now_iso,
        &mut completed,
        &mut snaps,
        &mut refused,
    ) else {
        panic!("expected identity Yield");
    };
    assert!(refused.is_none());

    // Pass 2: rollback triggers TransparencySecurityViolation (Recorded inside
    // outer savepoint), caller captures refusal and yields follow-up POST.
    completed.push(recorded_ok(&id_req, &bob, env.now_ms));
    let outcome2 = run_swallowed_step_then_post(
        &env,
        "u-swallow-rb",
        &env.now_iso,
        &mut completed,
        &mut snaps,
        &mut refused,
    );
    let RemoteStepOutcome::Yield(post_req) = outcome2 else {
        panic!("expected follow-up POST Yield, got {outcome2:?}");
    };
    // Exact `commands_enrolled_signer.rs` post-yield durability pattern:
    let mut captured_refusal = refused
        .take()
        .expect("swallowed TransparencySecurityViolation must be retained in refused");
    assert!(!std::mem::replace(&mut has_recorded_refusal, true));
    mark_transparency_incident_rolled_back(&mut captured_refusal);
    record_keying_security_incident(
        &mut HostStoragePort::new(&env.host),
        Some(RUNTIME_ORIGIN),
        "containers.share",
        "principal",
        None,
        None,
        &captured_refusal,
        &env.now_iso,
    );
    // Durable already on disk even if the workflow fails or is abandoned now.
    assert_single_rollback_incident(&env.host);

    // Pass 3: POST completes; taped SecurityViolation replays without writing a
    // second incident row or diverging.
    completed.push(recorded_ok(&post_req, &json!({ "ok": true }), env.now_ms));
    let outcome3 = run_swallowed_step_then_post(
        &env,
        "u-swallow-rb",
        &env.now_iso,
        &mut completed,
        &mut snaps,
        &mut refused,
    );
    assert!(
        matches!(outcome3, RemoteStepOutcome::Finished { ok: true, .. }),
        "{outcome3:?}"
    );
    assert!(has_recorded_refusal);
    assert_single_rollback_incident(&env.host);
}

#[test]
fn answered_replay_without_savepoint_tapes_violation_and_counts_incident_once() {
    let (env, mut bad_member, mut leaves) = setup_seeded_savepoint_env(0x81, "u-leave-bad", false);
    let (mut good_member, _) = identity_answer("u-leave-good", 0x84);
    leaves.push(identity_leaf_digest("u-leave-good", &good_member));
    bad_member["transparencyProof"] = env.envelope(&leaves, (1, 0, 0));
    good_member["transparencyProof"] = env.envelope(&leaves, (3, 2, 2));

    let (mut answers, mut snaps) = (Vec::new(), Vec::new());
    let run_pass = |answers: &mut Vec<RecordedHttpStep>,
                    snaps: &mut Vec<TransparencyTapeSnapshot>|
     -> (Option<HttpRequest>, Option<SyncError>) {
        let mut storage = HostStoragePort::new(&env.host);
        let mut http = StepHttpPort::answered_with_transparency(
            std::mem::take(answers),
            std::mem::take(snaps),
        );
        let mut client = env
            .rt()
            .build_step_sync_client(&mut http, &env.clock)
            .unwrap();
        let mut fetch = |uid: &str| {
            fetch_user_identity_unpinned(
                &mut storage,
                &mut client,
                uid,
                IdentityPinProvenance::Observed,
                &env.now_iso,
                ExpectedUserIdentityFingerprints::default(),
            )
        };
        let refusal = fetch("u-leave-bad").err();
        let _ = fetch("u-leave-good");
        drop(client);
        let (ret_ans, ret_snaps, wanted) = http.into_answers_with_transparency();
        *answers = ret_ans;
        *snaps = ret_snaps;
        (wanted, refusal)
    };

    let (req1, _) = run_pass(&mut answers, &mut snaps);
    answers.push(recorded_ok(&req1.unwrap(), &bad_member, env.now_ms));
    let (req2, err2) = run_pass(&mut answers, &mut snaps);
    assert!(
        err2.as_ref()
            .is_some_and(SyncError::is_transparency_violation)
    );
    answers.push(recorded_ok(&req2.unwrap(), &good_member, env.now_ms));
    let (req3, err3) = run_pass(&mut answers, &mut snaps);
    assert!(req3.is_none());
    assert!(
        err3.as_ref()
            .is_some_and(SyncError::is_transparency_violation)
    );

    assert_single_rollback_incident(&env.host);
    assert_eq!(log_seen_size(&env.host), 3);
}

struct FailPinPersistStorage<'a> {
    inner: HostStoragePort<'a, NativeCallbackHost>,
    fail_pin_writes_after_rollback: bool,
    saw_rollback: bool,
}

impl StoragePort for FailPinPersistStorage<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query
            .sql
            .starts_with("ROLLBACK TO SAVEPOINT tearleads_remote_wf_step")
        {
            self.saw_rollback = true;
        }
        if self.fail_pin_writes_after_rollback
            && self.saw_rollback
            && query.sql.contains("transparency_log_pins")
        {
            return Err(PortError::Io("injected pin persistence failure".to_owned()));
        }
        self.inner.exec(query)
    }
}

#[test]
fn savepoint_pin_preservation_surfaces_storage_error_instead_of_dropping() {
    let (env, mut carol, leaves) = setup_seeded_savepoint_env(0x88, "u-pin-err", true);
    env.host.advance_ms(25 * 3_600 * 1_000);
    let stale_now_iso = format_epoch_ms_iso(env.host.now_ms());
    carol["transparencyProof"] = env.envelope(&leaves, (3, 2, 2));

    let mut storage = FailPinPersistStorage {
        inner: HostStoragePort::new(&env.host),
        fail_pin_writes_after_rollback: true,
        saw_rollback: false,
    };
    let outcome = run_in_transparency_savepoint(&mut storage, true, false, true, |tx| {
        let mut http = StepHttpPort::replay(Ok(json_http_resp(&carol)));
        let mut client = env
            .rt()
            .build_step_sync_client(&mut http, &env.clock)
            .unwrap();
        let _ = fetch_and_pin_user_identity(
            tx,
            &mut client,
            "u-pin-err",
            IdentityPinProvenance::Link,
            &stale_now_iso,
        );
        RemoteStepOutcome::Yield(post_followup_req())
    });
    assert!(
        matches!(outcome, RemoteStepOutcome::Finished { ok: false, .. }),
        "pin persistence failure after rollback must fail closed, not Yield: {outcome:?}"
    );
}

struct FailIncidentWriteStorage<'a> {
    inner: HostStoragePort<'a, NativeCallbackHost>,
    fail_incident_writes: bool,
}

impl StoragePort for FailIncidentWriteStorage<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if self.fail_incident_writes && query.sql.contains("security_incidents") {
            return Err(PortError::Io("injected incident write failure".to_owned()));
        }
        self.inner.exec(query)
    }
}

#[test]
fn taped_violation_retries_after_failed_incident_write_and_never_double_counts() {
    use tearleads_client::ports::{
        RecordedIncidentStatus, RecordedTransparencyViolation, TapedIncidentDurability,
        TransparencyTapeStepState,
    };
    use tearleads_core::canonical::StringMap;
    use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
    use tearleads_engine::sync::transparency_gate::recorded_violation_to_sync_error;

    use crate::remote::remote_tape_transparency::settle_rolled_back_taped_violations;

    for (initial_durability, retry_on_commit) in [
        (
            TapedIncidentDurability::InSavepoint(RecordedIncidentStatus::Failed(
                "initial savepoint write failed".to_owned(),
            )),
            false,
        ),
        (
            TapedIncidentDurability::InSavepoint(RecordedIncidentStatus::Recorded(
                "inc-in-aborted-savepoint".to_owned(),
            )),
            true,
        ),
    ] {
        let env = TapeTestEnv::new(0x8C);
        let mut evidence_a = StringMap::new();
        let _ = evidence_a.insert("expectedSeenTreeSize".to_owned(), "2".to_owned());
        let rec = RecordedTransparencyViolation {
            refusal: KeyingRefusal::verification(KeyingVerificationCode::Rollback, "rollback"),
            log_id: LOG_ID.to_owned(),
            organization_id: Some("org-scope-1".to_owned()),
            code: KeyingVerificationCode::Rollback,
            evidence_hashes: evidence_a,
            durability: initial_durability,
        };
        let mut err = recorded_violation_to_sync_error(&rec, false);
        let mut snaps = vec![TransparencyTapeSnapshot {
            key: "/auth/user-identity/u-fail-inc".to_owned(),
            captured_pins: Vec::new(),
            state: TransparencyTapeStepState::SecurityViolation(Box::new(rec)),
        }];

        // First yield rollback: outside incident write fails -> transitions to RolledBack.
        let mut failing = FailIncidentWriteStorage {
            inner: HostStoragePort::new(&env.host),
            fail_incident_writes: true,
        };
        settle_rolled_back_taped_violations(
            &mut failing,
            RUNTIME_ORIGIN,
            "principal.group.rotate",
            &env.now_iso,
            false,
            &mut snaps,
            Some(&mut err),
        );
        assert!(matches!(
            &snaps[0].state,
            TransparencyTapeStepState::SecurityViolation(v)
                if v.durability == TapedIncidentDurability::RolledBack
        ));
        assert_eq!(
            list_security_incidents(&mut HostStoragePort::new(&env.host), 10)
                .unwrap()
                .len(),
            0
        );

        // Next pass (either another rollback OR a commit): storage recovers ->
        // persists once preserving organization_id, records the real
        // incident_id in Durable(id), and never double-counts `err`.
        let mut ok_storage = HostStoragePort::new(&env.host);
        settle_rolled_back_taped_violations(
            &mut ok_storage,
            RUNTIME_ORIGIN,
            "principal.group.rotate",
            &env.now_iso,
            retry_on_commit,
            &mut snaps,
            Some(&mut err),
        );
        let stored = list_security_incidents(&mut ok_storage, 10).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].organization_id.as_deref(), Some("org-scope-1"));
        assert!(matches!(
            &snaps[0].state,
            TransparencyTapeStepState::SecurityViolation(v)
                if v.durability == TapedIncidentDurability::Durable(stored[0].id.clone())
        ));
        let _ = record_keying_security_incident(
            &mut ok_storage,
            Some(RUNTIME_ORIGIN),
            "principal.group.rotate",
            "principal",
            None,
            None,
            &err,
            &env.now_iso,
        );
        assert_single_rollback_incident(&env.host);
    }
}

#[test]
fn taped_violations_with_distinct_evidence_hashes_do_not_collide() {
    use tearleads_client::ports::{
        RecordedTransparencyViolation, TapedIncidentDurability, TransparencyTapeStepState,
    };
    use tearleads_core::canonical::StringMap;
    use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
    use tearleads_engine::sync::transparency_gate::recorded_violation_to_sync_error;

    let env = TapeTestEnv::new(0x8D);
    let mut evidence_a = StringMap::new();
    let _ = evidence_a.insert("expectedSeenTreeSize".to_owned(), "2".to_owned());
    let mut evidence_b = StringMap::new();
    let _ = evidence_b.insert("expectedSeenTreeSize".to_owned(), "9".to_owned());

    let first = RecordedTransparencyViolation {
        refusal: KeyingRefusal::verification(KeyingVerificationCode::Rollback, "rollback"),
        log_id: LOG_ID.to_owned(),
        organization_id: Some("org-scope-1".to_owned()),
        code: KeyingVerificationCode::Rollback,
        evidence_hashes: evidence_a,
        durability: TapedIncidentDurability::Durable("inc-first".to_owned()),
    };
    let mut distinct_err = recorded_violation_to_sync_error(
        &RecordedTransparencyViolation {
            evidence_hashes: evidence_b,
            ..first.clone()
        },
        true,
    );
    let snaps = vec![TransparencyTapeSnapshot {
        key: "/auth/user-identity/u-first".to_owned(),
        captured_pins: Vec::new(),
        state: TransparencyTapeStepState::SecurityViolation(Box::new(first)),
    }];

    // A second violation on the same log & code with different evidence must
    // not inherit the first violation's Durable incident_id.
    crate::remote::remote_tape_transparency::sync_taped_error_incident_outcome(
        &snaps,
        &mut distinct_err,
        false,
    );
    let mut storage = HostStoragePort::new(&env.host);
    let _ = record_keying_security_incident(
        &mut storage,
        Some(RUNTIME_ORIGIN),
        "principal.group.rotate",
        "principal",
        None,
        None,
        &distinct_err,
        &env.now_iso,
    );
    let stored = list_security_incidents(&mut storage, 10).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].organization_id.as_deref(), Some("org-scope-1"));
}
