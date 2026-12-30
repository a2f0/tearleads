//! Concurrent-pin-advance recapture/retry and retry-exhaustion tests across
//! `UserIdentityReadStep`, `fetch_user_identity_unpinned`, `PeerChainWarmupStep`,
//! and `VouchForSignersStep` (`#3771`).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::VecDeque;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_org_observed_identity_pin,
};
use tearleads_core::canonical::StringSet;
use tearleads_core::transparency::{
    LogProofBundle, TransparencyLeaf, TransparencyTrustManifest, TransparencyVerificationPolicy,
    parse_known_checkpoints_json,
};
use tearleads_sqlite::NativeSqliteConnection;

use super::MAX_TRANSPARENCY_CONCURRENT_RETRIES;
use super::transparency_gate_step_tests::{make_executor, ok_http, setup_purge_vouch_step};
use super::transparency_gate_tests::{
    IdentityProofFixture, NOW_ISO, ORIGIN, assert_no_incidents, has_pin, known_sizes_from_request,
    now_unix, pinned_sizes, setup_log,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::auth::ExpectedUserIdentityFingerprints;
use crate::sync::device_chain_history::fetch_user_identity_unpinned;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::sync::user_identity_step::UserIdentityReadStep;
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use crate::test_support::{FixedClock, TestRng};
use crate::transparency::transparency_enforce_tests::{EngineLogFixture, enforce_single};
use crate::transparency::{TransparencyLogScope, capture_expected_transparency_pins};

type TestDeps<'a> =
    StepRuntimeDeps<'a, ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>>;

fn advance_durable_pin(
    db: &mut NativeSqliteConnection,
    manifest: &TransparencyTrustManifest,
    bundle: LogProofBundle,
    leaf: &TransparencyLeaf,
) {
    let captured =
        capture_expected_transparency_pins(db, manifest, &[TransparencyLogScope::Global]).unwrap();
    enforce_single(
        db,
        manifest,
        &captured,
        bundle,
        leaf,
        TransparencyVerificationPolicy::default(),
        now_unix(),
    )
    .unwrap();
}

/// Delegates `StoragePort` while injecting concurrent durable pin advances
/// right before `SAVEPOINT enforce_transparency_proof` begins.
struct AdvancingPinStorage<'a> {
    inner: &'a mut NativeSqliteConnection,
    manifest: TransparencyTrustManifest,
    pending: VecDeque<(LogProofBundle, TransparencyLeaf)>,
}

impl StoragePort for AdvancingPinStorage<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.starts_with("SAVEPOINT ")
            && query.sql.contains("enforce_transparency")
            && let Some((bundle, leaf)) = self.pending.pop_front()
        {
            advance_durable_pin(self.inner, &self.manifest, bundle, &leaf);
        }
        self.inner.exec(query)
    }
}

const EXHAUST_ATTEMPTS: usize = MAX_TRANSPARENCY_CONCURRENT_RETRIES as usize + 1;
const FIXTURE_USERS: usize = EXHAUST_ATTEMPTS + 1;

fn prepare_retry_fixture(
    seed: u8,
) -> (
    NativeSqliteConnection,
    EngineLogFixture,
    TransparencyTrustManifest,
    FixedClock,
    [IdentityProofFixture; FIXTURE_USERS],
    [usize; FIXTURE_USERS],
) {
    let (db, mut fx, manifest, clock) = setup_log(seed);
    let users: [IdentityProofFixture; FIXTURE_USERS] = std::array::from_fn(|i| {
        let name = if i + 1 == FIXTURE_USERS {
            "u-target".to_owned()
        } else {
            format!("u-c{i}")
        };
        IdentityProofFixture::new(&name, seed.wrapping_add(u8::try_from(i + 1).unwrap()))
    });
    let indices: [usize; FIXTURE_USERS] = std::array::from_fn(|i| fx.append(&users[i].leaf));
    (db, fx, manifest, clock, users, indices)
}

fn make_deps<'a>(
    exec: &'a mut DefaultSyncLaneExecutor,
    db: &'a mut NativeSqliteConnection,
    rng: &'a mut TestRng,
    held: &'a mut HeldProjectionCitations,
) -> TestDeps<'a> {
    StepRuntimeDeps {
        exec,
        storage: db,
        blob_store: None,
        crypto: &PureRustBulkCrypto,
        rng,
        held_citations: held,
        editing_sessions: None,
        env: StepHttpEnv {
            api_origin: ORIGIN,
            bearer_token: Some("tok"),
            now_ms: now_unix() * 1_000,
            now_iso: NOW_ISO,
        },
    }
}

fn concurrent_advances<'a>(
    fx: &EngineLogFixture,
    users: &'a [IdentityProofFixture; FIXTURE_USERS],
    indices: [usize; FIXTURE_USERS],
) -> [(LogProofBundle, &'a TransparencyLeaf); EXHAUST_ATTEMPTS] {
    std::array::from_fn(|i| {
        (
            fx.bundle((i + 1, i + 1), (i, i), now_unix(), &[indices[i]], i + 1),
            &users[i].leaf,
        )
    })
}

fn assert_exhausted(err: &SyncError) {
    assert!(
        matches!(err, SyncError::ReadDeferred(m) if m.contains("exhausted")),
        "expected transient ReadDeferred retry exhaustion error, got {err:?}"
    );
    assert!(err.is_transient_failure());
    assert!(err.is_temporary());
}

#[test]
fn user_identity_read_step_exhausts_concurrent_pin_retries() {
    let (mut db, fx, manifest, _, users, idx) = prepare_retry_fixture(0x31);
    let target = &users[EXHAUST_ATTEMPTS];
    let mut step = UserIdentityReadStep::new(
        &target.user_id,
        IdentityPinProvenance::Link,
        ExpectedUserIdentityFingerprints::default(),
    )
    .with_transparency_manifest(Some(manifest.clone()));

    let mut progress = step.step(&mut db, ORIGIN, NOW_ISO, None).unwrap();
    for (attempt, (adv_bundle, adv_leaf)) in concurrent_advances(&fx, &users, idx)
        .into_iter()
        .enumerate()
    {
        assert!(matches!(progress, VerifiedReadProgress::Get(_)));
        let parsed = parse_known_checkpoints_json(&step.request_headers()[0].value).unwrap();
        let sz = u64::try_from(attempt).unwrap();
        assert_eq!(
            (parsed[0].seen_tree_size, parsed[0].witnessed_tree_size),
            (sz, sz)
        );
        advance_durable_pin(&mut db, &manifest, adv_bundle, adv_leaf);
        let resp = target.with_bundle(&fx.bundle(
            (FIXTURE_USERS, FIXTURE_USERS),
            (attempt, attempt),
            now_unix(),
            &[idx[EXHAUST_ATTEMPTS]],
            FIXTURE_USERS,
        ));
        let res = step.step(&mut db, ORIGIN, NOW_ISO, Some(Ok(resp)));
        if attempt < usize::from(MAX_TRANSPARENCY_CONCURRENT_RETRIES) {
            progress = res.unwrap();
        } else {
            assert_exhausted(&res.expect_err("final advance must exhaust retries"));
        }
    }
    assert!(!has_pin(&mut db, &target.user_id));
    let expected = u64::try_from(EXHAUST_ATTEMPTS).unwrap();
    assert_eq!(pinned_sizes(&mut db), (expected, expected));
    assert_no_incidents(&mut db);
}

#[test]
fn fetch_user_identity_unpinned_recaptures_retries_and_exhausts() {
    // 1. Single concurrent advance recaptures updated pins and succeeds.
    let (mut db, fx, manifest, clock, users, idx) = prepare_retry_fixture(0x32);
    let target = &users[EXHAUST_ATTEMPTS];
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &target.with_bundle(&fx.bundle(
                (FIXTURE_USERS, FIXTURE_USERS),
                (0, 0),
                now_unix(),
                &[idx[EXHAUST_ATTEMPTS]],
                FIXTURE_USERS,
            )),
        ),
        json_resp(
            200,
            &target.with_bundle(&fx.bundle(
                (FIXTURE_USERS, FIXTURE_USERS),
                (1, 1),
                now_unix(),
                &[idx[EXHAUST_ATTEMPTS]],
                FIXTURE_USERS,
            )),
        ),
    ]);
    {
        let mut storage = AdvancingPinStorage {
            inner: &mut db,
            manifest: manifest.clone(),
            pending: VecDeque::from([(
                fx.bundle((1, 1), (0, 0), now_unix(), &[idx[0]], 1),
                users[0].leaf.clone(),
            )]),
        };
        let mut client = authed_client(&mut http, &clock);
        client.set_transparency_manifest(Some(manifest));
        let pin = fetch_user_identity_unpinned(
            &mut storage,
            &mut client,
            &target.user_id,
            IdentityPinProvenance::Observed,
            NOW_ISO,
            ExpectedUserIdentityFingerprints::default(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(pin.user_id, target.user_id);
    }
    assert_eq!(http.seen.len(), 2);
    assert_eq!(known_sizes_from_request(&http.seen[0]), (0, 0));
    assert_eq!(known_sizes_from_request(&http.seen[1]), (1, 1));
    assert!(!has_pin(&mut db, &target.user_id));
    let full = u64::try_from(FIXTURE_USERS).unwrap();
    assert_eq!(pinned_sizes(&mut db), (full, full));
    assert_no_incidents(&mut db);

    // 2. Consecutive concurrent advances exceeding the retry cap exhaust retries.
    let (mut db2, fx2, manifest2, clock2, users2, idx2) = prepare_retry_fixture(0x33);
    let tgt2 = &users2[EXHAUST_ATTEMPTS];
    let mut http2 = ScriptedHttp::new(
        (0..EXHAUST_ATTEMPTS)
            .map(|a| {
                json_resp(
                    200,
                    &tgt2.with_bundle(&fx2.bundle(
                        (FIXTURE_USERS, FIXTURE_USERS),
                        (a, a),
                        now_unix(),
                        &[idx2[EXHAUST_ATTEMPTS]],
                        FIXTURE_USERS,
                    )),
                )
            })
            .collect(),
    );
    {
        let pending = concurrent_advances(&fx2, &users2, idx2)
            .into_iter()
            .map(|(b, l)| (b, l.clone()))
            .collect();
        let mut storage = AdvancingPinStorage {
            inner: &mut db2,
            manifest: manifest2.clone(),
            pending,
        };
        let mut client = authed_client(&mut http2, &clock2);
        client.set_transparency_manifest(Some(manifest2));
        assert_exhausted(
            &fetch_user_identity_unpinned(
                &mut storage,
                &mut client,
                &tgt2.user_id,
                IdentityPinProvenance::Observed,
                NOW_ISO,
                ExpectedUserIdentityFingerprints::default(),
            )
            .expect_err("concurrent advances must exhaust retries"),
        );
    }
    assert_eq!(http2.seen.len(), EXHAUST_ATTEMPTS);
    let last_known = u64::from(MAX_TRANSPARENCY_CONCURRENT_RETRIES);
    assert_eq!(
        known_sizes_from_request(&http2.seen[EXHAUST_ATTEMPTS - 1]),
        (last_known, last_known)
    );
    assert_no_incidents(&mut db2);
}

struct StepRetryCase<'a>(
    &'a EngineLogFixture,
    &'a TransparencyTrustManifest,
    &'a [IdentityProofFixture; FIXTURE_USERS],
    [usize; FIXTURE_USERS],
);

fn drive_step_machine_retry<T>(
    deps: &mut TestDeps<'_>,
    case: &StepRetryCase<'_>,
    exhaust: bool,
    mut step_fn: impl FnMut(
        &mut TestDeps<'_>,
        Option<Result<tearleads_client::ports::HttpResponse, tearleads_client::ports::PortError>>,
    ) -> Result<SyncStepProgress<T>, SyncError>,
) -> Option<SyncStepProgress<T>> {
    let StepRetryCase(fx, manifest, users, idx) = *case;
    let target = &users[EXHAUST_ATTEMPTS];
    let advances = concurrent_advances(fx, users, idx);
    let mut next_req = step_fn(deps, None).unwrap();
    if !exhaust {
        let (adv_b, adv_l) = advances.into_iter().next().unwrap();
        let SyncStepProgress::NeedHttp(req0) = next_req else {
            panic!("expected initial identity request");
        };
        assert_eq!(known_sizes_from_request(&req0), (0, 0));
        advance_durable_pin(deps.storage, manifest, adv_b, adv_l);
        let resp0 = ok_http(&target.with_bundle(&fx.bundle(
            (FIXTURE_USERS, FIXTURE_USERS),
            (0, 0),
            now_unix(),
            &[idx[EXHAUST_ATTEMPTS]],
            FIXTURE_USERS,
        )));
        let SyncStepProgress::NeedHttp(req1) = step_fn(deps, Some(Ok(resp0))).unwrap() else {
            panic!("expected retry identity request");
        };
        assert_eq!(known_sizes_from_request(&req1), (1, 1));
        let resp1 = ok_http(&target.with_bundle(&fx.bundle(
            (FIXTURE_USERS, FIXTURE_USERS),
            (1, 1),
            now_unix(),
            &[idx[EXHAUST_ATTEMPTS]],
            FIXTURE_USERS,
        )));
        return Some(step_fn(deps, Some(Ok(resp1))).unwrap());
    }
    for (attempt, (adv_b, adv_l)) in advances.into_iter().enumerate() {
        let SyncStepProgress::NeedHttp(req) = next_req else {
            panic!("expected identity request at attempt {attempt}");
        };
        let sz = u64::try_from(attempt).unwrap();
        assert_eq!(known_sizes_from_request(&req), (sz, sz));
        advance_durable_pin(deps.storage, manifest, adv_b, adv_l);
        let resp = ok_http(&target.with_bundle(&fx.bundle(
            (FIXTURE_USERS, FIXTURE_USERS),
            (attempt, attempt),
            now_unix(),
            &[idx[EXHAUST_ATTEMPTS]],
            FIXTURE_USERS,
        )));
        let res = step_fn(deps, Some(Ok(resp)));
        if attempt < usize::from(MAX_TRANSPARENCY_CONCURRENT_RETRIES) {
            next_req = res.unwrap();
        } else {
            assert_exhausted(&res.err().expect("final advance must exhaust retries"));
            return None;
        }
    }
    unreachable!()
}

#[test]
fn peer_chain_warmup_recaptures_retries_and_exhausts() {
    let full = u64::try_from(FIXTURE_USERS).unwrap();
    for holding in [false, true] {
        let (mut db, fx, manifest, _, users, idx) =
            prepare_retry_fixture(if holding { 0x35 } else { 0x34 });
        let mut exec = make_executor(manifest.clone());
        let (mut rng, mut held) = (TestRng(11), HeldProjectionCitations::default());
        let mut deps = make_deps(&mut exec, &mut db, &mut rng, &mut held);
        let mut attempted = StringSet::new();
        let raw = PeerChainWarmupStep::new_in(
            None,
            vec![users[EXHAUST_ATTEMPTS].user_id.clone()],
            &attempted,
        );
        let mut step = if holding { raw.holding() } else { raw };
        let case = StepRetryCase(&fx, &manifest, &users, idx);
        let next = drive_step_machine_retry(&mut deps, &case, false, |d, i| {
            step.step(d, i, &mut attempted)
        })
        .unwrap();
        let SyncStepProgress::NeedHttp(dev_req) = next else {
            panic!("expected device-states request");
        };
        assert!(dev_req.url.contains("/auth/device-states/"));
        assert_eq!(
            has_pin(deps.storage, &users[EXHAUST_ATTEMPTS].user_id),
            !holding
        );
        assert_eq!(pinned_sizes(deps.storage), (full, full));
        assert_no_incidents(deps.storage);
    }

    let (mut db, fx, manifest, _, users, idx) = prepare_retry_fixture(0x36);
    let mut exec = make_executor(manifest.clone());
    let (mut rng, mut held) = (TestRng(12), HeldProjectionCitations::default());
    let mut deps = make_deps(&mut exec, &mut db, &mut rng, &mut held);
    let mut attempted = StringSet::new();
    let mut step = PeerChainWarmupStep::new_in(
        None,
        vec![users[EXHAUST_ATTEMPTS].user_id.clone()],
        &attempted,
    );
    let case = StepRetryCase(&fx, &manifest, &users, idx);
    let _ = drive_step_machine_retry(&mut deps, &case, true, |d, inc| {
        step.step(d, inc, &mut attempted)
    });
    assert!(!has_pin(deps.storage, &users[EXHAUST_ATTEMPTS].user_id));
    assert_no_incidents(deps.storage);
}

#[test]
fn vouch_for_signers_recaptures_retries_and_exhausts() {
    let full = u64::try_from(FIXTURE_USERS).unwrap();
    {
        let (mut db, fx, manifest, _, users, idx) = prepare_retry_fixture(0x37);
        let mut exec = make_executor(manifest.clone());
        let (mut step, _) = setup_purge_vouch_step(&mut exec, &users[EXHAUST_ATTEMPTS]);
        let (mut rng, mut held) = (TestRng(13), HeldProjectionCitations::default());
        let mut deps = make_deps(&mut exec, &mut db, &mut rng, &mut held);
        let case = StepRetryCase(&fx, &manifest, &users, idx);
        let done =
            drive_step_machine_retry(&mut deps, &case, false, |d, i| step.step(d, i)).unwrap();
        assert!(matches!(done, SyncStepProgress::Done(())));
        assert!(
            get_org_observed_identity_pin(
                deps.storage,
                ORIGIN,
                "org-1",
                &users[EXHAUST_ATTEMPTS].user_id,
            )
            .unwrap()
            .is_some()
        );
        assert_eq!(pinned_sizes(deps.storage), (full, full));
        assert_no_incidents(deps.storage);
    }

    let (mut db, fx, manifest, _, users, idx) = prepare_retry_fixture(0x38);
    let mut exec = make_executor(manifest.clone());
    let (mut step, _) = setup_purge_vouch_step(&mut exec, &users[EXHAUST_ATTEMPTS]);
    let (mut rng, mut held) = (TestRng(14), HeldProjectionCitations::default());
    let mut deps = make_deps(&mut exec, &mut db, &mut rng, &mut held);
    let case = StepRetryCase(&fx, &manifest, &users, idx);
    let _ = drive_step_machine_retry(&mut deps, &case, true, |d, inc| step.step(d, inc));
    assert!(
        get_org_observed_identity_pin(
            deps.storage,
            ORIGIN,
            "org-1",
            &users[EXHAUST_ATTEMPTS].user_id,
        )
        .unwrap()
        .is_none()
    );
    assert_no_incidents(deps.storage);
}

#[test]
fn step_ask_person_preserves_recorded_transparency_violation_refusal() {
    use crate::sync::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};
    use crate::sync::steps::repair::step_repair::{RepairDocumentAncestorsStep, RepairPhase};

    let (mut db, fx, manifest, _, users, idx) = prepare_retry_fixture(0x39);
    let b2 = fx.bundle((2, 2), (0, 0), now_unix(), &[idx[0]], 2);
    advance_durable_pin(&mut db, &manifest, b2, &users[0].leaf);
    let mut exec = make_executor(manifest);
    let question = exec.asked_people.question(
        String::new(),
        users[EXHAUST_ATTEMPTS].user_id.clone(),
        None,
        1_000,
    );
    let mut outdated = OutdatedRecipients::for_org(None);
    outdated.users.push(users[EXHAUST_ATTEMPTS].user_id.clone());
    let mut step = RepairDocumentAncestorsStep::of_unread_folder("c-1".to_owned());
    let (mut rng, mut held) = (TestRng(15), HeldProjectionCitations::default());
    let mut deps = make_deps(&mut exec, &mut db, &mut rng, &mut held);

    let req = step
        .step_ask_person(
            &mut deps,
            question,
            RecipientRefreshStep::new(outdated),
            RepairPhase::NextTarget,
            None,
        )
        .unwrap()
        .expect("expected identity GET");
    assert_eq!(known_sizes_from_request(&req), (2, 2));

    let RepairPhase::AskPerson {
        question,
        refresh,
        then,
    } = std::mem::replace(&mut step.phase, RepairPhase::NextTarget)
    else {
        panic!("expected AskPerson phase");
    };
    let rb = ok_http(&users[EXHAUST_ATTEMPTS].with_bundle(&fx.bundle(
        (1, 1),
        (0, 0),
        now_unix(),
        &[idx[0]],
        1,
    )));
    let next = step
        .step_ask_person(&mut deps, question, refresh, *then, Some(Ok(rb)))
        .unwrap();
    assert!(next.is_none());
    assert!(
        step.refusal
            .as_ref()
            .is_some_and(SyncError::is_transparency_violation)
    );
}
