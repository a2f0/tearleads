//! Runtime tests for transparency manifest survival across credential reinstall
//! and handover (Major 3), runtime client propagation (Major 2), savepoint
//! rollback durability for incidents and monotonic pins (Major 4), and
//! concurrent pin advance tolerance across tape/answered replays (Major 5).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort, TransparencyTapeSnapshot,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::transparency::{Digest, parse_known_checkpoints_json};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::{ExpectedUserIdentityFingerprints, fetch_and_pin_user_identity};
use tearleads_engine::sync::device_chain_history::fetch_user_identity_unpinned;
use tearleads_engine::sync::step_projection_checkpoints::{
    keying_incident_code, record_keying_security_incident,
};
use tearleads_engine::sync::transparency_gate::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort, format_epoch_ms_iso};
use crate::org::tests_verified_read_transparency::{
    LOG_ID, RUNTIME_ORIGIN, build_envelope_json, identity_leaf_digest, setup_transparency_runtime,
};
use crate::remote::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, http_request_digest, is_mutating_http_request,
};
use crate::remote::remote_tape_transparency::{
    mark_transparency_incident_rolled_back, run_in_transparency_commit_savepoint,
    run_in_transparency_savepoint,
};
use crate::sync::step_http_port::{StepHttpPort, TapePhase};
use crate::sync::tests_http_slot_races::identity_answer;
use crate::test_host::NativeCallbackHost;

fn json_http_resp(body: &Value) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: Vec::new(),
        body: serde_json::to_vec(body).unwrap(),
    }
}

fn known_sizes_in_req(req: &HttpRequest) -> (u64, u64) {
    let raw = req
        .headers
        .iter()
        .find(|h| {
            h.name
                .eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
        })
        .expect("missing X-Tearleads-Known-Checkpoints header")
        .value
        .as_str();
    let parsed = parse_known_checkpoints_json(raw).unwrap();
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].log_id, LOG_ID);
    (parsed[0].seen_tree_size, parsed[0].witnessed_tree_size)
}

fn seed_dummy_pin(storage: &mut HostStoragePort<'_, NativeCallbackHost>, uid: &str) {
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "trusted_user_identity_pins"
                (identity_trust_domain, user_id, format_version, signing_suite,
                 signing_public_key, signing_key_fingerprint, encapsulation_suite,
                 encapsulation_public_key, encapsulation_key_fingerprint,
                 first_seen_at, provenance)
                VALUES (?1, ?2, 1, 'ML-DSA-87', 'AAAA', ?3, 'ML-KEM-1024', 'BBBB', ?4, ?5, 'link')"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(RUNTIME_ORIGIN.to_owned()),
                SqlValue::Text(uid.to_owned()),
                SqlValue::Text("a".repeat(64)),
                SqlValue::Text("b".repeat(64)),
                SqlValue::Text("2026-12-29T12:00:00.000Z".to_owned()),
            ],
        })
        .unwrap();
}

fn has_runtime_pin(host: &NativeCallbackHost, uid: &str) -> bool {
    let mut storage = HostStoragePort::new(host);
    get_trusted_user_identity_pin(&mut storage, RUNTIME_ORIGIN, uid)
        .unwrap()
        .is_some()
}

fn log_seen_size(host: &NativeCallbackHost) -> u64 {
    let mut storage = HostStoragePort::new(host);
    get_transparency_log_pin(&mut storage, LOG_ID)
        .unwrap()
        .unwrap()
        .latest_seen_checkpoint
        .unsigned
        .tree_size
}

fn recorded_ok(req: &HttpRequest, body: &Value, now_ms: u64) -> RecordedHttpStep {
    RecordedHttpStep {
        request_digest: http_request_digest(req),
        mutating: is_mutating_http_request(req),
        response: Ok(json_http_resp(body)),
        answered_at_ms: now_ms,
    }
}

struct TapeTestEnv {
    host: NativeCallbackHost,
    state: crate::session_state::WasmEngineState,
    log_fp: String,
    sk: Vec<u8>,
    now_ms: u64,
    now_unix: u64,
    now_iso: String,
    clock: FixedClock,
}

impl TapeTestEnv {
    fn new(seed: u8) -> Self {
        let (host, state, log_fp, sk) = setup_transparency_runtime(seed);
        let now_ms = host.now_ms();
        Self {
            host,
            state,
            log_fp,
            sk,
            now_ms,
            now_unix: now_ms / 1_000,
            now_iso: format_epoch_ms_iso(now_ms),
            clock: FixedClock(now_ms),
        }
    }

    fn rt(&self) -> &crate::sync::sync_runtime::WasmSyncRuntime {
        self.state.sync.as_ref().unwrap()
    }

    fn envelope(&self, leaves: &[Digest], sizes: (usize, usize, usize)) -> Value {
        self.envelope_at(leaves, sizes, &self.now_iso, self.now_unix)
    }

    fn envelope_at(
        &self,
        leaves: &[Digest],
        sizes: (usize, usize, usize),
        issued_iso: &str,
        issued_unix: u64,
    ) -> Value {
        build_envelope_json(
            &self.log_fp,
            &self.sk,
            leaves,
            sizes,
            issued_iso,
            issued_unix,
        )
    }

    fn fetch_in_tx(
        &self,
        tx: &mut HostStoragePort<'_, NativeCallbackHost>,
        uid: &str,
        resp: &Value,
        now_iso: &str,
    ) -> Result<tearleads_client::repos::identity_pins::TrustedUserIdentityPin, SyncError> {
        let mut http = StepHttpPort::replay(Ok(json_http_resp(resp)));
        let mut client = self.rt().build_step_sync_client(&mut http, &self.clock)?;
        fetch_and_pin_user_identity(tx, &mut client, uid, IdentityPinProvenance::Link, now_iso)
    }

    fn seed_pin(&self, uid: &str, resp: &Value) {
        let mut storage = HostStoragePort::new(&self.host);
        let _ = self
            .fetch_in_tx(&mut storage, uid, resp, &self.now_iso)
            .unwrap();
    }

    fn run_tape_pass<T>(
        &self,
        completed: &mut Vec<RecordedHttpStep>,
        snaps: &mut Vec<TransparencyTapeSnapshot>,
        may_have_committed: bool,
        f: impl FnOnce(
            &mut HostStoragePort<'_, NativeCallbackHost>,
            &mut tearleads_engine::sync::http::SyncHttpClient<'_, StepHttpPort, FixedClock>,
        ) -> Result<T, SyncError>,
    ) -> RemoteStepOutcome {
        let mut storage = HostStoragePort::new(&self.host);
        run_in_transparency_savepoint(&mut storage, true, false, true, |tx| {
            let mut http = StepHttpPort::tape_with_snapshots(
                std::mem::take(completed),
                Vec::new(),
                std::mem::take(snaps),
            );
            let res = {
                let mut client = self
                    .rt()
                    .build_step_sync_client(&mut http, &self.clock)
                    .unwrap();
                f(tx, &mut client)
            };
            let (ret_steps, _, ret_snaps, phase) = http.into_tape_parts_with_snapshots();
            *completed = ret_steps;
            *snaps = ret_snaps;
            match phase {
                TapePhase::Captured(req) => RemoteStepOutcome::Yield(req),
                TapePhase::Diverged => RemoteStepOutcome::Diverged {
                    message: "diverged".to_owned(),
                    server_may_have_committed: may_have_committed,
                },
                TapePhase::Replaying { .. } => RemoteStepOutcome::Finished {
                    ok: res.is_ok(),
                    payload: json!({ "ok": res.is_ok() }),
                    invalidate_slices: Vec::new(),
                },
            }
        })
    }

    fn run_two_step_pass(
        &self,
        completed: &mut Vec<RecordedHttpStep>,
        snaps: &mut Vec<TransparencyTapeSnapshot>,
    ) -> RemoteStepOutcome {
        self.run_tape_pass(completed, snaps, false, |tx, client| {
            fetch_and_pin_user_identity(
                tx,
                client,
                "u-tape-alice",
                IdentityPinProvenance::Link,
                &self.now_iso,
            )
            .and_then(|_| {
                fetch_and_pin_user_identity(
                    tx,
                    client,
                    "u-tape-bob",
                    IdentityPinProvenance::Link,
                    &self.now_iso,
                )
            })
        })
    }
}

#[test]
fn runtime_build_step_sync_client_attaches_transparency_manifest() {
    let env = TapeTestEnv::new(0x64);
    let (mut target, _) = identity_answer("u-leave-check", 0x65);
    let leaf = identity_leaf_digest("u-leave-check", &target);

    let mut storage = HostStoragePort::new(&env.host);
    let mut http_bad = StepHttpPort::replay(Ok(json_http_resp(&target)));
    {
        let mut client = env
            .rt()
            .build_step_sync_client(&mut http_bad, &env.clock)
            .unwrap();
        assert!(client.transparency_manifest().is_some());
        let err = fetch_user_identity_unpinned(
            &mut storage,
            &mut client,
            "u-leave-check",
            IdentityPinProvenance::Observed,
            &env.now_iso,
            ExpectedUserIdentityFingerprints::default(),
        )
        .expect_err("step sync client must refuse missing transparencyProof");
        assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
    }
    target["transparencyProof"] = env.envelope(&[leaf], (1, 0, 0));
    let mut http_ok = StepHttpPort::replay(Ok(json_http_resp(&target)));
    let mut client = env
        .rt()
        .build_step_sync_client(&mut http_ok, &env.clock)
        .unwrap();
    let pin = fetch_user_identity_unpinned(
        &mut storage,
        &mut client,
        "u-leave-check",
        IdentityPinProvenance::Observed,
        &env.now_iso,
        ExpectedUserIdentityFingerprints::default(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(pin.user_id, "u-leave-check");
    assert_eq!(log_seen_size(&env.host), 1);
}

fn setup_seeded_savepoint_env(
    seed: u8,
    second_uid: &str,
    extra_second_leaf: bool,
) -> (TapeTestEnv, Value, Vec<Digest>) {
    let env = TapeTestEnv::new(seed);
    let (mut alice, _) = identity_answer("u-sp-alice", seed.wrapping_add(1));
    let (second, _) = identity_answer(second_uid, seed.wrapping_add(2));
    let mut leaves = vec![
        identity_leaf_digest("u-sp-alice", &alice),
        identity_leaf_digest(second_uid, &second),
    ];
    if extra_second_leaf {
        leaves.push(identity_leaf_digest(second_uid, &second));
    }
    alice["transparencyProof"] = env.envelope(&leaves, (2, 0, 0));
    env.seed_pin("u-sp-alice", &alice);
    (env, second, leaves)
}

#[test]
fn tape_savepoint_rollback_preserves_security_incidents() {
    let (env, mut bob, leaves) = setup_seeded_savepoint_env(0x66, "u-sp-bob", false);

    bob["transparencyProof"] = env.envelope(&leaves, (1, 0, 0));
    let mut kept_err: Option<SyncError> = None;
    {
        let mut storage = HostStoragePort::new(&env.host);
        let outcome = run_in_transparency_savepoint(&mut storage, true, false, true, |tx| {
            seed_dummy_pin(tx, "u-dummy-rollback");
            kept_err = Some(
                env.fetch_in_tx(tx, "u-sp-bob", &bob, &env.now_iso)
                    .expect_err("rollback must fail"),
            );
            RemoteStepOutcome::Finished {
                ok: false,
                payload: json!({ "error": "rollback" }),
                invalidate_slices: Vec::new(),
            }
        });
        assert!(matches!(
            outcome,
            RemoteStepOutcome::Finished { ok: false, .. }
        ));
        let mut err = kept_err.take().unwrap();
        mark_transparency_incident_rolled_back(&mut err);
        record_keying_security_incident(
            &mut storage,
            Some(RUNTIME_ORIGIN),
            "auth.user_identity",
            "principal",
            None,
            None,
            &err,
            &env.now_iso,
        );
        let incidents = list_security_incidents(&mut storage, 100).unwrap();
        assert_eq!(
            (
                incidents.len(),
                incidents[0].code.as_str(),
                incidents[0].occurrence_count
            ),
            (1, "rollback", 1)
        );
    }
    assert!(!has_runtime_pin(&env.host, "u-dummy-rollback"));

    let mut storage = HostStoragePort::new(&env.host);
    let err = run_in_transparency_commit_savepoint(&mut storage, true, |tx| {
        seed_dummy_pin(tx, "u-dummy-commit-sp");
        env.fetch_in_tx(tx, "u-sp-bob", &bob, &env.now_iso)
    })
    .expect_err("rollback must fail");
    assert_eq!(keying_incident_code(&err), Some("rollback"));
    assert!(!has_runtime_pin(&env.host, "u-dummy-commit-sp"));
}

#[test]
fn tape_savepoint_rollback_preserves_monotonic_pins_on_witness_expiry() {
    let (env, mut carol, leaves) = setup_seeded_savepoint_env(0x6A, "u-sp-carol", true);

    env.host.advance_ms(25 * 3_600 * 1_000);
    let stale_now_iso = format_epoch_ms_iso(env.host.now_ms());
    carol["transparencyProof"] = env.envelope(&leaves, (3, 2, 2));
    let mut storage = HostStoragePort::new(&env.host);
    let outcome = run_in_transparency_savepoint(&mut storage, true, false, true, |tx| {
        seed_dummy_pin(tx, "u-dummy-stale");
        let err = env
            .fetch_in_tx(tx, "u-sp-carol", &carol, &stale_now_iso)
            .expect_err("expired witness must fail closed");
        assert!(matches!(
            err,
            SyncError::TransparencyWitnessFreshnessExpired(_)
        ));
        RemoteStepOutcome::Finished {
            ok: false,
            payload: json!({ "error": "stale" }),
            invalidate_slices: Vec::new(),
        }
    });
    assert!(matches!(
        outcome,
        RemoteStepOutcome::Finished { ok: false, .. }
    ));
    assert!(!has_runtime_pin(&env.host, "u-dummy-stale"));
    assert!(!has_runtime_pin(&env.host, "u-sp-carol"));
    assert_eq!(log_seen_size(&env.host), 3);
}

#[test]
fn tape_replay_handles_concurrent_pin_advance_without_divergence_or_false_rollback() {
    let env = TapeTestEnv::new(0x71);
    let (mut concurrent_user, _) = identity_answer("u-concurrent", 0x72);
    let (mut alice, _) = identity_answer("u-tape-alice", 0x73);
    let (mut bob, _) = identity_answer("u-tape-bob", 0x74);
    let leaves = vec![
        identity_leaf_digest("u-concurrent", &concurrent_user),
        identity_leaf_digest("u-tape-alice", &alice),
        identity_leaf_digest("u-tape-bob", &bob),
    ];

    let (mut completed, mut snaps) = (Vec::new(), Vec::new());

    // Pass 1: captures (0, 0) and yields GET /auth/user-identity/u-tape-alice.
    let RemoteStepOutcome::Yield(req1) = env.run_two_step_pass(&mut completed, &mut snaps) else {
        panic!("expected Yield on pass 1");
    };
    assert_eq!(known_sizes_in_req(&req1), (0, 0));

    // Concurrent operation advances durable transparency_log_pins (0, 0) -> (1, 1).
    concurrent_user["transparencyProof"] = env.envelope(&leaves, (1, 0, 0));
    env.seed_pin("u-concurrent", &concurrent_user);

    // Pass 2: alice (0 -> 2) hits ConcurrentPinAdvance and retries with (1, 1), NOT Diverged!
    alice["transparencyProof"] = env.envelope(&leaves, (2, 0, 1));
    completed.push(recorded_ok(&req1, &alice, env.now_ms));
    let RemoteStepOutcome::Yield(req1_retry) = env.run_two_step_pass(&mut completed, &mut snaps)
    else {
        panic!("expected recapture retry Yield on pass 2 (not Diverged)");
    };
    assert_eq!(known_sizes_in_req(&req1_retry), (1, 1));

    // Pass 3: alice retry (1 -> 2) persists monotonic pin (2, 2) across Yield rollback, yields bob.
    alice["transparencyProof"] = env.envelope(&leaves, (2, 1, 1));
    completed.push(recorded_ok(&req1_retry, &alice, env.now_ms));
    let RemoteStepOutcome::Yield(req2) = env.run_two_step_pass(&mut completed, &mut snaps) else {
        panic!("expected Step 2 Yield on pass 3");
    };
    assert!(req2.url.ends_with("/auth/user-identity/u-tape-bob"));
    assert_eq!(known_sizes_in_req(&req2), (2, 2));
    assert!(!has_runtime_pin(&env.host, "u-tape-alice"));
    assert_eq!(log_seen_size(&env.host), 2);

    // Pass 4: bob (2 -> 3) finishes cleanly; Step 1 replays as Verified (zero false rollback).
    bob["transparencyProof"] = env.envelope(&leaves, (3, 2, 2));
    completed.push(recorded_ok(&req2, &bob, env.now_ms));
    let outcome = env.run_two_step_pass(&mut completed, &mut snaps);
    assert!(
        matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. }),
        "{outcome:?}"
    );
    assert!(has_runtime_pin(&env.host, "u-tape-alice") && has_runtime_pin(&env.host, "u-tape-bob"));
    assert_eq!(log_seen_size(&env.host), 3);
    assert_eq!(
        list_security_incidents(&mut HostStoragePort::new(&env.host), 100)
            .unwrap()
            .len(),
        0
    );
}

fn run_replay_identity_step(
    env: &TapeTestEnv,
    use_answered_mode: bool,
    unpinned: bool,
    uid: &str,
    steps: &mut Vec<RecordedHttpStep>,
    snaps: &mut Vec<TransparencyTapeSnapshot>,
) -> (Result<bool, SyncError>, Option<HttpRequest>) {
    let mut storage = HostStoragePort::new(&env.host);
    let mut http = if use_answered_mode {
        StepHttpPort::answered_with_transparency(std::mem::take(steps), std::mem::take(snaps))
    } else {
        StepHttpPort::tape_with_snapshots(std::mem::take(steps), Vec::new(), std::mem::take(snaps))
    };
    let outcome = {
        let mut client = env
            .rt()
            .build_step_sync_client(&mut http, &env.clock)
            .unwrap();
        // Intentionally pass the frozen workflow-start `env.now_iso`.
        if unpinned {
            fetch_user_identity_unpinned(
                &mut storage,
                &mut client,
                uid,
                IdentityPinProvenance::Observed,
                &env.now_iso,
                ExpectedUserIdentityFingerprints::default(),
            )
            .map(|opt| opt.is_some())
        } else {
            fetch_and_pin_user_identity(
                &mut storage,
                &mut client,
                uid,
                IdentityPinProvenance::Link,
                &env.now_iso,
            )
            .map(|_| true)
        }
    };
    let (ret_steps, ret_snaps, wanted) = if use_answered_mode {
        http.into_answers_with_transparency()
    } else {
        let (completed, _, s, phase) = http.into_tape_parts_with_snapshots();
        let req = match phase {
            TapePhase::Captured(req) => Some(req),
            _ => None,
        };
        (completed, s, req)
    };
    *steps = ret_steps;
    *snaps = ret_snaps;
    (outcome, wanted)
}

fn assert_replay_uses_answer_arrival_clock(seed: u8, use_answered_mode: bool) {
    let env = TapeTestEnv::new(seed);
    let (mut fresh_user, _) = identity_answer("u-clock-fresh", seed.wrapping_add(1));
    let (mut unpinned_user, _) = identity_answer("u-clock-unpinned", seed.wrapping_add(2));
    let (mut stale_user, _) = identity_answer("u-clock-stale", seed.wrapping_add(3));
    let leaves = vec![
        identity_leaf_digest("u-clock-fresh", &fresh_user),
        identity_leaf_digest("u-clock-unpinned", &unpinned_user),
        identity_leaf_digest("u-clock-stale", &stale_user),
    ];

    // 1. Advance host clock +10 minutes (> 5m future skew relative to frozen `env.now_iso`)
    // before the response arrives with a proof freshly cosigned at `T0 + 10m`.
    // Exercises both `run_verified_read` (`fetch_and_pin_user_identity`) and
    // `device_chain_history::fetch_user_identity_unpinned`.
    let (mut steps, mut snaps) = (Vec::new(), Vec::new());
    let (_, req1) = run_replay_identity_step(
        &env,
        use_answered_mode,
        false,
        "u-clock-fresh",
        &mut steps,
        &mut snaps,
    );
    let req1 = req1.expect("initial pass must yield GET");
    env.host.advance_ms(10 * 60 * 1_000);
    let t1_ms = env.host.now_ms();
    let t1_iso = format_epoch_ms_iso(t1_ms);
    fresh_user["transparencyProof"] = env.envelope_at(&leaves, (1, 0, 0), &t1_iso, t1_ms / 1_000);
    steps.push(recorded_ok(&req1, &fresh_user, t1_ms));
    let (fresh_outcome, wanted1) = run_replay_identity_step(
        &env,
        use_answered_mode,
        false,
        "u-clock-fresh",
        &mut steps,
        &mut snaps,
    );
    assert!(wanted1.is_none());
    assert!(
        fresh_outcome.is_ok(),
        "fresh proof at T0+10m must pass: {fresh_outcome:?}"
    );
    assert!(has_runtime_pin(&env.host, "u-clock-fresh"));

    let (mut u_steps, mut u_snaps) = (Vec::new(), Vec::new());
    let (_, u_req) = run_replay_identity_step(
        &env,
        use_answered_mode,
        true,
        "u-clock-unpinned",
        &mut u_steps,
        &mut u_snaps,
    );
    let u_req = u_req.expect("unpinned pass must yield GET");
    unpinned_user["transparencyProof"] =
        env.envelope_at(&leaves, (2, 1, 1), &t1_iso, t1_ms / 1_000);
    u_steps.push(recorded_ok(&u_req, &unpinned_user, t1_ms));
    let (unpinned_outcome, u_wanted) = run_replay_identity_step(
        &env,
        use_answered_mode,
        true,
        "u-clock-unpinned",
        &mut u_steps,
        &mut u_snaps,
    );
    assert!(u_wanted.is_none());
    assert!(
        unpinned_outcome.is_ok(),
        "unpinned fresh proof at T0+10m must pass: {unpinned_outcome:?}"
    );
    assert_eq!(log_seen_size(&env.host), 2);

    // 2. Advance host clock +25 hours (> 24h freshness window) and deliver a
    // proof still cosigned at `T0 + 10m`; must fail closed as expired rather
    // than under-counting checkpoint age against frozen `env.now_iso`.
    let (mut steps2, mut snaps2) = (Vec::new(), Vec::new());
    let (_, req2) = run_replay_identity_step(
        &env,
        use_answered_mode,
        false,
        "u-clock-stale",
        &mut steps2,
        &mut snaps2,
    );
    let req2 = req2.expect("stale workflow must yield GET");
    env.host.advance_ms(25 * 3_600 * 1_000);
    let t2_ms = env.host.now_ms();
    stale_user["transparencyProof"] = env.envelope_at(&leaves, (3, 2, 2), &t1_iso, t1_ms / 1_000);
    steps2.push(recorded_ok(&req2, &stale_user, t2_ms));
    let (stale_outcome, wanted2) = run_replay_identity_step(
        &env,
        use_answered_mode,
        false,
        "u-clock-stale",
        &mut steps2,
        &mut snaps2,
    );
    assert!(wanted2.is_none());
    assert!(
        matches!(
            stale_outcome,
            Err(SyncError::TransparencyWitnessFreshnessExpired(_))
        ),
        "25h-stale checkpoint must fail closed using answered_at_ms, got {stale_outcome:?}"
    );
    assert!(!has_runtime_pin(&env.host, "u-clock-stale"));
}

#[test]
fn tape_replay_enforces_witness_freshness_using_answer_arrival_time() {
    assert_replay_uses_answer_arrival_clock(0x91, false);
}

#[test]
fn answered_replay_enforces_witness_freshness_using_answer_arrival_time() {
    assert_replay_uses_answer_arrival_clock(0x95, true);
}

#[path = "tests_tape_transparency_swallowed.rs"]
mod swallowed;
