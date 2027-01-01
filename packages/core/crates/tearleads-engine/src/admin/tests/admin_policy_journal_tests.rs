#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::rc::Rc;

use serde_json::json;
use tearleads_client::ports::{
    HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, SqlQuery, SqlQueryResult,
    StoragePort,
};
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::transparency::{
    PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyProofEnvelope,
    TransparencyTrustManifest, TransparencyVerificationPolicy,
};

use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID as ADMIN_GRP, MEMBER_GRP, NOW_CLOCK_MS, ORG_ID, SIGNED_AT,
};
use super::admin_policy_tests::{
    InitialOrgIds, TestIdentityKeys, founder_initial_group_policy, founder_initial_org_policy,
};
use super::test_admin_client;
use crate::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalReadResult, JournalRecoveryOutcome, JournalSigningKeypair,
    JournalSubmitOutcome, PrincipalMutationJournalScope, UnreadableJournalReason,
    abandon_journaled_principal_mutation, discard_unreadable_journaled_principal_mutation,
    open_principal_mutation, read_journaled_principal_mutation,
    recover_journaled_principal_mutation, seal_principal_mutation,
    submit_journaled_principal_mutation,
};
use crate::sync::SyncError;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};
use crate::transparency::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, envelope_to_json, make_manifest,
};
use crate::transparency::{
    TransparencyEnforcementContext, capture_all_manifest_transparency_pins,
    enforce_transparency_proof_and_commit,
};

const CUSTOM_GRP: &str = "44444444-4444-4444-8444-444444444444";

struct JournalTestEnv {
    db: tearleads_sqlite::NativeSqliteConnection,
    clock: FixedClock,
    rng: TestRng,
    alice: TestIdentityKeys,
    bob: TestIdentityKeys,
    scope: PrincipalMutationJournalScope,
    create_mut: AuthoredPrincipalMutation,
    create_resp: serde_json::Value,
    del_mut: AuthoredPrincipalMutation,
    del_resp: serde_json::Value,
    _dir: TempTestDir,
}

impl JournalTestEnv {
    fn new(dir_prefix: &str, db_name: &str, db_seed: u8, rng_seed: u8) -> Self {
        let dir = TempTestDir::new(dir_prefix);
        let db = open_chacha_db(&dir, db_name, db_seed);
        let clock = FixedClock(NOW_CLOCK_MS);
        let mut rng = TestRng(rng_seed);
        let alice = TestIdentityKeys::generate(&mut rng, ALICE);
        let bob = TestIdentityKeys::generate(&mut rng, BOB);
        let (scope, create_mut, create_resp, del_mut, del_resp) =
            build_journal_fixture(&mut rng, &alice);
        Self {
            db,
            clock,
            rng,
            alice,
            bob,
            scope,
            create_mut,
            create_resp,
            del_mut,
            del_resp,
            _dir: dir,
        }
    }
}

fn build_journal_fixture(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
) -> (
    PrincipalMutationJournalScope,
    AuthoredPrincipalMutation,
    serde_json::Value,
    AuthoredPrincipalMutation,
    serde_json::Value,
) {
    let scope = PrincipalMutationJournalScope {
        identity_trust_domain: "tearleads.test".to_owned(),
        organization_id: ORG_ID.to_owned(),
        user_id: ALICE.to_owned(),
        signing_fingerprint: alice.dsa_fp.clone(),
        device_signer: None,
    };
    let g1 = founder_initial_group_policy(rng, alice, CUSTOM_GRP, "ct-1", SIGNED_AT);
    let adm1 = founder_initial_group_policy(rng, alice, ADMIN_GRP, "ct-adm", SIGNED_AT);
    let mem1 = founder_initial_group_policy(rng, alice, MEMBER_GRP, "ct-mem", SIGNED_AT);
    let org1 = founder_initial_org_policy(
        rng,
        alice,
        InitialOrgIds {
            organization: ORG_ID,
            admin_group: ADMIN_GRP,
            member_group: MEMBER_GRP,
        },
        &[adm1.head, mem1.head, g1.head.clone()],
        SIGNED_AT,
    );
    let create_mut = AuthoredPrincipalMutation::GroupCreate {
        group_id: CUSTOM_GRP.to_owned(),
        request: json!({
            "groupId": CUSTOM_GRP,
            "initialGroupPolicy": g1.request_json,
            "organizationPolicy": org1.request_json,
        }),
    };
    let create_resp = json!({
        "group": {
            "groupId": CUSTOM_GRP,
            "organizationId": ORG_ID,
            "createdAt": SIGNED_AT,
            "isBuiltin": false,
            "currentState": {
                "stateHash": g1.head.state_hash,
                "version": g1.head.version,
                "keyEpoch": g1.head.key_epoch,
                "keyFingerprint": g1.head.key_fingerprint,
                "memberCount": 1,
            },
        },
        "initialGroupPolicy": { "createdAt": SIGNED_AT, "head": g1.head.to_json(), "containerMutations": [] },
        "organizationPolicy": { "createdAt": SIGNED_AT, "head": org1.head.to_json(), "containerMutations": [] },
    });
    let del_mut = AuthoredPrincipalMutation::GroupDelete {
        group_id: CUSTOM_GRP.to_owned(),
        request: json!({ "organizationPolicy": org1.request_json }),
    };
    let del_resp = json!({
        "deleted": true,
        "groupId": CUSTOM_GRP,
        "organizationId": ORG_ID,
        "organizationPolicy": { "createdAt": SIGNED_AT, "head": org1.head.to_json(), "containerMutations": [] },
    });
    (scope, create_mut, create_resp, del_mut, del_resp)
}

#[test]
fn durable_policy_journal_seal_submit_and_crash_recovery() {
    let mut env = JournalTestEnv::new("admin-journal", "journal.db", 31, 19);
    let JournalTestEnv {
        ref mut db,
        ref clock,
        ref mut rng,
        ref alice,
        ref bob,
        ref scope,
        ref create_mut,
        ref create_resp,
        ref del_mut,
        ref del_resp,
        ..
    } = env;

    // 1. Seal/open round-trip and wrong-key refusal.
    let sealed =
        seal_principal_mutation(rng, scope, create_mut, &alice.dsa_pk, &alice.dsa_sk).unwrap();
    assert_eq!(
        open_principal_mutation(scope, &sealed, &alice.dsa_pk).unwrap(),
        *create_mut
    );
    assert!(open_principal_mutation(scope, &sealed, &bob.dsa_pk).is_err());

    // 2. Ambiguous 503 during submit RETAINS journal row; subsequent recover retries 202 and clears!
    let mut http = ScriptedHttp::new(vec![
        json_resp(503, &json!({ "error": "gateway timeout" })),
        json_resp(
            202,
            &json!({ "code": "principal_history_preparation_pending", "committed": false, "progressToken": "p1" }),
        ),
        json_resp(200, create_resp),
    ]);
    let mut client = test_admin_client(&mut http, clock, ALICE, "tok-pol");
    client.set_preparation_wait_hook(Box::new(|_| {}));
    let alice_keys = JournalSigningKeypair {
        public_key: &alice.dsa_pk,
        secret_key: &alice.dsa_sk,
    };
    let sub1 = submit_journaled_principal_mutation(
        db,
        &mut client,
        rng,
        scope,
        create_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(sub1, JournalSubmitOutcome::OutcomeUnknown { .. }));
    assert!(matches!(
        read_journaled_principal_mutation(db, scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Pending(_)
    ));

    let rec =
        recover_journaled_principal_mutation(db, &mut client, scope, &alice.dsa_pk, None).unwrap();
    assert!(matches!(rec, JournalRecoveryOutcome::Recovered { .. }));
    assert_eq!(
        read_journaled_principal_mutation(db, scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Empty
    );

    // 3. Initial 409 clears attempt immediately; DELETE group sends JSON body!
    let mut http2 = ScriptedHttp::new(vec![
        json_resp(409, &json!({ "error": "stale head" })),
        json_resp(200, del_resp),
    ]);
    let mut client2 = test_admin_client(&mut http2, clock, ALICE, "tok-pol");
    let ref_out = submit_journaled_principal_mutation(
        db,
        &mut client2,
        rng,
        scope,
        del_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(
        ref_out,
        JournalSubmitOutcome::InitialRefusal { .. }
    ));
    let del_ok = submit_journaled_principal_mutation(
        db,
        &mut client2,
        rng,
        scope,
        del_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(del_ok, JournalSubmitOutcome::Committed { .. }));
    drop(client2);
    assert_eq!(http2.seen[1].method, HttpMethod::Delete);
    assert_ne!(http2.seen[1].body.len(), 0);
}

#[test]
fn durable_policy_journal_recovery_conflict_abandon_and_discard_unreadable() {
    let mut env = JournalTestEnv::new("admin-journal-2", "journal2.db", 32, 23);
    let JournalTestEnv {
        ref mut db,
        ref clock,
        ref mut rng,
        ref alice,
        ref bob,
        ref scope,
        ref del_mut,
        ..
    } = env;

    // Recovery refusal (409) retains journal row; explicit abandon clears it.
    let mut http3 = ScriptedHttp::new(vec![
        json_resp(503, &json!({ "error": "transient" })),
        json_resp(409, &json!({ "error": "conflict on recovery" })),
    ]);
    let mut client3 = test_admin_client(&mut http3, clock, ALICE, "tok-pol");
    let alice_keys = JournalSigningKeypair {
        public_key: &alice.dsa_pk,
        secret_key: &alice.dsa_sk,
    };
    assert!(matches!(
        submit_journaled_principal_mutation(
            db,
            &mut client3,
            rng,
            scope,
            del_mut,
            alice_keys,
            None,
        )
        .unwrap(),
        JournalSubmitOutcome::OutcomeUnknown { .. }
    ));
    assert!(matches!(
        recover_journaled_principal_mutation(db, &mut client3, scope, &alice.dsa_pk, None).unwrap(),
        JournalRecoveryOutcome::OutcomeUnknown { .. }
    ));
    assert!(
        abandon_journaled_principal_mutation(db, scope, &alice.dsa_pk, del_mut, false).is_err()
    );
    assert!(abandon_journaled_principal_mutation(db, scope, &alice.dsa_pk, del_mut, true).unwrap());

    // Wrong caller key MUST NOT mark or discard a valid pending row (SignerMismatch);
    // genuine row corruption IS unreadable under Alice's scope key and discardable by record_id.
    let mut http4 = ScriptedHttp::new(vec![json_resp(503, &json!({ "error": "transient" }))]);
    let mut client4 = test_admin_client(&mut http4, clock, ALICE, "tok-pol");
    let _ = submit_journaled_principal_mutation(
        db,
        &mut client4,
        rng,
        scope,
        del_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(
        read_journaled_principal_mutation(db, scope, &bob.dsa_pk),
        Err(SyncError::Keying(ref r))
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignerMismatch)
    ));
    assert!(matches!(
        discard_unreadable_journaled_principal_mutation(db, scope, &bob.dsa_pk, "any", true),
        Err(SyncError::Keying(ref r))
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignerMismatch)
    ));
    assert!(matches!(
        read_journaled_principal_mutation(db, scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Pending(_)
    ));

    // Corrupt persisted signature in SQLite so Alice's authentic key genuinely fails auth.
    db.exec(&SqlQuery {
        sql: "UPDATE principal_mutation_journal SET signature = 'AAAA'".to_owned(),
        bindings: vec![],
    })
    .unwrap();
    let JournalReadResult::Unreadable { record_id, reason } =
        read_journaled_principal_mutation(db, scope, &alice.dsa_pk).unwrap()
    else {
        panic!("expected Unreadable for corrupted signature under scope key");
    };
    assert_eq!(reason, UnreadableJournalReason::Authentication);
    assert!(
        discard_unreadable_journaled_principal_mutation(
            db,
            scope,
            &alice.dsa_pk,
            &record_id,
            true,
        )
        .unwrap()
    );
    assert_eq!(
        read_journaled_principal_mutation(db, scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Empty
    );
}

#[test]
fn journal_two_factor_refusal_and_http_preparation_exhausted_or_ambiguous() {
    let dir = TempTestDir::new("admin-pj-edge");
    let mut db = open_chacha_db(&dir, "pj-edge.db", 73);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0x73);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let (scope, _, _, del_mut, _) = build_journal_fixture(&mut rng, &alice);

    // 1. 401 two_factor_required is a certified initial refusal and deletes the journal row.
    let mut http_2fa = ScriptedHttp::new(vec![json_resp(
        401,
        &json!({ "code": "two_factor_required", "error": "2fa required" }),
    )]);
    let mut client_2fa = test_admin_client(&mut http_2fa, &clock, ALICE, "tok-pol");
    let outcome = submit_journaled_principal_mutation(
        &mut db,
        &mut client_2fa,
        &mut rng,
        &scope,
        &del_mut,
        JournalSigningKeypair {
            public_key: &alice.dsa_pk,
            secret_key: &alice.dsa_sk,
        },
        None,
    )
    .unwrap();
    assert!(matches!(
        outcome,
        JournalSubmitOutcome::InitialRefusal {
            error: SyncError::TwoFactorRequired(_)
        }
    ));
    drop(client_2fa);
    assert_eq!(http_2fa.seen.len(), 1);
    assert_eq!(
        read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Empty
    );

    // 2. 202 without a wait hook returns PreparationExhausted with Retry-After capped at 60_000 ms.
    let mut prep_202 = json_resp(
        202,
        &json!({ "code": "principal_history_preparation_pending", "committed": false, "progressToken": "pt-1" }),
    );
    prep_202.headers.push(tearleads_client::ports::HttpHeader {
        name: "Retry-After".to_owned(),
        value: "999999".to_owned(),
    });
    let mut http_no_hook = ScriptedHttp::new(vec![prep_202.clone()]);
    let mut client_no_hook = test_admin_client(&mut http_no_hook, &clock, ALICE, "tok-pol");
    let no_hook_err = client_no_hook.get_json("/test", true).unwrap_err();
    assert!(matches!(
        no_hook_err,
        SyncError::PreparationExhausted(ex)
            if ex.attempts == 1 && ex.retry_after_ms == Some(60_000)
    ));

    // 3. 202 followed by ambiguous 503 (without rollback proof) -> AmbiguousPreparationOutcome.
    let mut http_amb = ScriptedHttp::new(vec![
        prep_202.clone(),
        json_resp(503, &json!({ "error": "upstream interrupted" })),
    ]);
    let mut client_amb = test_admin_client(&mut http_amb, &clock, ALICE, "tok-pol");
    client_amb.set_preparation_wait_hook(|_| {});
    assert!(matches!(
        client_amb.get_json("/test", true),
        Err(SyncError::AmbiguousPreparationOutcome(_))
    ));

    // 4. Exhausting max_preparation_attempts with wait hook -> PreparationExhausted { attempts: 2 }.
    let mut http_ex = ScriptedHttp::new(vec![prep_202.clone(), prep_202]);
    let mut client_ex = test_admin_client(&mut http_ex, &clock, ALICE, "tok-pol");
    client_ex.set_max_preparation_attempts(2);
    client_ex.set_preparation_wait_hook(|_| {});
    assert!(matches!(
        client_ex.get_json("/test", true),
        Err(SyncError::PreparationExhausted(ex)) if ex.attempts == 2
    ));
}

struct SharedStorage<S>(Rc<RefCell<S>>);

impl<S: StoragePort> StoragePort for SharedStorage<S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.0.borrow_mut().exec(query)
    }
    fn exec_batch(&mut self, queries: &[SqlQuery]) -> Result<Vec<SqlQueryResult>, PortError> {
        self.0.borrow_mut().exec_batch(queries)
    }
}

struct ConcurrentPinFollowupHttp {
    post_response: HttpResponse,
    followup_response: HttpResponse,
    on_post: Option<Box<dyn FnOnce()>>,
    seen: Vec<(HttpMethod, String)>,
}

impl HttpPort for ConcurrentPinFollowupHttp {
    fn send(&mut self, req: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.seen.push((req.method, req.url.clone()));
        if req.url.contains("/proofs/consistency") {
            return Ok(self.followup_response.clone());
        }
        if let Some(hook) = self.on_post.take() {
            hook();
        }
        Ok(self.post_response.clone())
    }
}

fn commit_pin_step(
    db: &mut dyn StoragePort,
    fx: &EngineLogFixture,
    manifest: &TransparencyTrustManifest,
    (size, prev, idx): (usize, usize, usize),
    leaf: &TransparencyLeaf,
    now_unix: u64,
) {
    let cap = capture_all_manifest_transparency_pins(db, manifest).unwrap();
    let env = TransparencyProofEnvelope {
        logs: vec![fx.bundle((size, size), (prev, prev), now_unix - 5, &[idx], size)],
    };
    let ctx = TransparencyEnforcementContext {
        manifest,
        captured: &cap,
        envelope: &env,
        required_leaves: std::slice::from_ref(leaf),
        required_log_ids: &[],
        policy: TransparencyVerificationPolicy::default(),
        trust_domain: Some("https://api.tearleads.test"),
        operation: "test.pin_seed",
        organization_id: None,
        now_unix_seconds: now_unix,
        now_iso: SIGNED_AT,
    };
    let _ = enforce_transparency_proof_and_commit(db, &ctx).unwrap();
}

fn policy_leaf_from_head(head: &serde_json::Value) -> TransparencyLeaf {
    let kind = if head["principalType"].as_str() == Some("organization") {
        ManagedPrincipalKind::Organization
    } else {
        ManagedPrincipalKind::Group
    };
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: ORG_ID.to_owned(),
        principal_type: kind,
        principal_id: head["principalId"].as_str().unwrap().to_owned(),
        policy_version: head["version"].as_u64().unwrap(),
        prev_hash: None,
        key_epoch: head["keyEpoch"].as_u64().unwrap(),
        state_hash: head["stateHash"].as_str().unwrap().to_owned(),
        key_fingerprint: head["keyFingerprint"].as_str().unwrap().to_owned(),
    })
}

fn seed_group_policy_leaf(tag: u8) -> TransparencyLeaf {
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: ORG_ID.to_owned(),
        principal_type: ManagedPrincipalKind::Group,
        principal_id: format!("seed-grp-{tag}"),
        policy_version: 1,
        prev_hash: None,
        key_epoch: 1,
        state_hash: format!("{tag:02x}").repeat(32),
        key_fingerprint: format!("{:02x}", tag + 10).repeat(32),
    })
}

#[test]
fn journal_committed_mutation_with_401_or_409_transparency_followup_keeps_journal() {
    for (followup_status, followup_code) in [(401_u16, "unauthorized"), (409_u16, "conflict")] {
        let dir = TempTestDir::new("admin-pj-tf");
        let db_name = format!("pj-tf-{followup_status}.db");
        let db_rc = Rc::new(RefCell::new(open_chacha_db(&dir, &db_name, 81)));
        let mut db = SharedStorage(Rc::clone(&db_rc));
        let mut db_concurrent = SharedStorage(Rc::clone(&db_rc));
        let clock = FixedClock(1_765_000_000_000);
        let now_unix = clock.0 / 1_000;
        let mut rng = TestRng(0x81);
        let alice = TestIdentityKeys::generate(&mut rng, ALICE);
        let (scope, create_mut, mut create_resp, _, _) = build_journal_fixture(&mut rng, &alice);

        let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x41; 32], "wit-1", [0x42; 32]);
        let manifest = make_manifest(&fx, None);
        let (l0, l1) = (seed_group_policy_leaf(1), seed_group_policy_leaf(2));
        let l_grp = policy_leaf_from_head(&create_resp["initialGroupPolicy"]["head"]);
        let l_org = policy_leaf_from_head(&create_resp["organizationPolicy"]["head"]);
        let (i0, i1, ig, io) = (
            fx.append(&l0),
            fx.append(&l1),
            fx.append(&l_grp),
            fx.append(&l_org),
        );

        commit_pin_step(&mut db, &fx, &manifest, (1, 0, i0), &l0, now_unix);
        create_resp["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![fx.bundle((4, 4), (1, 1), now_unix - 5, &[ig, io], 4)],
        });

        let manifest_bg = manifest.clone();
        let mut http = ConcurrentPinFollowupHttp {
            post_response: json_resp(200, &create_resp),
            followup_response: json_resp(
                followup_status,
                &json!({ "code": followup_code, "error": "proof follow-up failed" }),
            ),
            on_post: Some(Box::new(move || {
                commit_pin_step(
                    &mut db_concurrent,
                    &fx,
                    &manifest_bg,
                    (2, 1, i1),
                    &l1,
                    now_unix,
                );
            })),
            seen: Vec::new(),
        };
        let mut client = test_admin_client(&mut http, &clock, ALICE, "tok-pol");
        client
            .as_sync_client_mut()
            .set_transparency_manifest(Some(manifest));
        let outcome = submit_journaled_principal_mutation(
            &mut db,
            &mut client,
            &mut rng,
            &scope,
            &create_mut,
            JournalSigningKeypair {
                public_key: &alice.dsa_pk,
                secret_key: &alice.dsa_sk,
            },
            None,
        )
        .unwrap();
        drop(client);
        assert_eq!(http.seen.len(), 2, "expected POST + consistency follow-up");
        assert!(
            http.seen[1]
                .1
                .contains("/proofs/consistency?first=2&second=4")
        );
        assert!(
            matches!(
                outcome,
                JournalSubmitOutcome::OutcomeUnknown {
                    error: SyncError::TransparencyFollowupFailed(_)
                }
            ),
            "follow-up {followup_status} must return OutcomeUnknown(TransparencyFollowupFailed), got {outcome:?}"
        );
        assert!(
            matches!(
                read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap(),
                JournalReadResult::Pending(_)
            ),
            "follow-up {followup_status} must keep pending journal row"
        );
    }
}

#[path = "admin_policy_journal_restored_tests.rs"]
mod restored;
