#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{HttpMethod, SqlQuery, StoragePort};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalReadResult, JournalRecoveryOutcome, JournalSigningKeypair,
    JournalSubmitOutcome, PrincipalMutationJournalScope, UnreadableJournalReason,
    abandon_journaled_principal_mutation, discard_unreadable_journaled_principal_mutation,
    open_principal_mutation, read_journaled_principal_mutation,
    recover_journaled_principal_mutation, seal_principal_mutation,
    submit_journaled_principal_mutation,
};
use crate::admin::policy_mutations_ops::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, build_initial_group_policy,
    build_initial_organization_policy,
};
use crate::admin_policy_tests::TestIdentityKeys;
use crate::sync::SyncError;
use crate::sync::http::SessionContext;
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const ADMIN_GRP: &str = "22222222-2222-4222-8222-222222222222";
const MEMBER_GRP: &str = "33333333-3333-4333-8333-333333333333";
const CUSTOM_GRP: &str = "44444444-4444-4444-8444-444444444444";
const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SIGNED_AT: &str = "2026-04-01T12:00:00.000Z";

fn admin_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> AdminHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = AdminHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok-pol".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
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
    let g1 = build_initial_group_policy(
        rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: CUSTOM_GRP,
            payload_ciphertext: "ct-1",
            initial_projection: &[alice.projection("admin")],
            initial_member_targets: &[alice.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let adm1 = build_initial_group_policy(
        rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: ADMIN_GRP,
            payload_ciphertext: "ct-adm",
            initial_projection: &[alice.projection("admin")],
            initial_member_targets: &[alice.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let mem1 = build_initial_group_policy(
        rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: MEMBER_GRP,
            payload_ciphertext: "ct-mem",
            initial_projection: &[alice.projection("admin")],
            initial_member_targets: &[alice.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let org1 = build_initial_organization_policy(
        rng,
        &alice.signer(),
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &[adm1.head, mem1.head, g1.head.clone()],
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(1),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let create_mut = AuthoredPrincipalMutation::GroupCreate {
        group_id: CUSTOM_GRP.to_owned(),
        request: json!({
            "groupId": CUSTOM_GRP,
            "initialGroupPolicy": g1.request_json,
            "organizationPolicy": org1.request_json,
        }),
    };
    let create_resp = json!({
        "group": { "groupId": CUSTOM_GRP, "currentState": { "stateHash": g1.head.state_hash } },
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
    let dir = TempTestDir::new("admin-journal");
    let mut db = open_chacha_db(&dir, "journal.db", 31);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(19);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (scope, create_mut, create_resp, del_mut, del_resp) =
        build_journal_fixture(&mut rng, &alice);

    // 1. Seal/open round-trip and wrong-key refusal.
    let sealed =
        seal_principal_mutation(&mut rng, &scope, &create_mut, &alice.dsa_pk, &alice.dsa_sk)
            .unwrap();
    assert_eq!(
        open_principal_mutation(&scope, &sealed, &alice.dsa_pk).unwrap(),
        create_mut
    );
    assert!(open_principal_mutation(&scope, &sealed, &bob.dsa_pk).is_err());

    // 2. Ambiguous 503 during submit RETAINS journal row; subsequent recover retries 202 and clears!
    let mut http = ScriptedHttp::new(vec![
        json_resp(503, &json!({ "error": "gateway timeout" })),
        json_resp(
            202,
            &json!({ "code": "principal_history_preparation_pending", "committed": false, "progressToken": "p1" }),
        ),
        json_resp(200, &create_resp),
    ]);
    let mut client = admin_client(&mut http, &clock);
    client.set_preparation_wait_hook(Box::new(|_| {}));
    let alice_keys = JournalSigningKeypair {
        public_key: &alice.dsa_pk,
        secret_key: &alice.dsa_sk,
    };
    let sub1 = submit_journaled_principal_mutation(
        &mut db,
        &mut client,
        &mut rng,
        &scope,
        &create_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(sub1, JournalSubmitOutcome::OutcomeUnknown { .. }));
    assert!(matches!(
        read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Pending(_)
    ));

    let rec =
        recover_journaled_principal_mutation(&mut db, &mut client, &scope, &alice.dsa_pk, None)
            .unwrap();
    assert!(matches!(rec, JournalRecoveryOutcome::Recovered { .. }));
    assert_eq!(
        read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Empty
    );

    // 3. Initial 409 clears attempt immediately; DELETE group sends JSON body!
    let mut http2 = ScriptedHttp::new(vec![
        json_resp(409, &json!({ "error": "stale head" })),
        json_resp(200, &del_resp),
    ]);
    let mut client2 = admin_client(&mut http2, &clock);
    let ref_out = submit_journaled_principal_mutation(
        &mut db,
        &mut client2,
        &mut rng,
        &scope,
        &del_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(
        ref_out,
        JournalSubmitOutcome::InitialRefusal { .. }
    ));
    let del_ok = submit_journaled_principal_mutation(
        &mut db,
        &mut client2,
        &mut rng,
        &scope,
        &del_mut,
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
    let dir = TempTestDir::new("admin-journal-2");
    let mut db = open_chacha_db(&dir, "journal2.db", 32);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(23);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (scope, _, _, del_mut, _) = build_journal_fixture(&mut rng, &alice);

    // Recovery refusal (409) retains journal row; explicit abandon clears it.
    let mut http3 = ScriptedHttp::new(vec![
        json_resp(503, &json!({ "error": "transient" })),
        json_resp(409, &json!({ "error": "conflict on recovery" })),
    ]);
    let mut client3 = admin_client(&mut http3, &clock);
    let alice_keys = JournalSigningKeypair {
        public_key: &alice.dsa_pk,
        secret_key: &alice.dsa_sk,
    };
    assert!(matches!(
        submit_journaled_principal_mutation(
            &mut db,
            &mut client3,
            &mut rng,
            &scope,
            &del_mut,
            alice_keys,
            None,
        )
        .unwrap(),
        JournalSubmitOutcome::OutcomeUnknown { .. }
    ));
    assert!(matches!(
        recover_journaled_principal_mutation(&mut db, &mut client3, &scope, &alice.dsa_pk, None)
            .unwrap(),
        JournalRecoveryOutcome::OutcomeUnknown { .. }
    ));
    assert!(
        abandon_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk, &del_mut, false)
            .is_err()
    );
    assert!(
        abandon_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk, &del_mut, true)
            .unwrap()
    );

    // Wrong caller key MUST NOT mark or discard a valid pending row (SignerMismatch);
    // genuine row corruption IS unreadable under Alice's scope key and discardable by record_id.
    let mut http4 = ScriptedHttp::new(vec![json_resp(503, &json!({ "error": "transient" }))]);
    let mut client4 = admin_client(&mut http4, &clock);
    let _ = submit_journaled_principal_mutation(
        &mut db,
        &mut client4,
        &mut rng,
        &scope,
        &del_mut,
        alice_keys,
        None,
    )
    .unwrap();
    assert!(matches!(
        read_journaled_principal_mutation(&mut db, &scope, &bob.dsa_pk),
        Err(SyncError::Keying(ref r))
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignerMismatch)
    ));
    assert!(matches!(
        discard_unreadable_journaled_principal_mutation(&mut db, &scope, &bob.dsa_pk, "any", true),
        Err(SyncError::Keying(ref r))
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignerMismatch)
    ));
    assert!(matches!(
        read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap(),
        JournalReadResult::Pending(_)
    ));

    // Corrupt persisted signature in SQLite so Alice's authentic key genuinely fails auth.
    db.exec(&SqlQuery {
        sql: "UPDATE principal_mutation_journal SET signature = 'AAAA'".to_owned(),
        bindings: vec![],
    })
    .unwrap();
    let JournalReadResult::Unreadable { record_id, reason } =
        read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap()
    else {
        panic!("expected Unreadable for corrupted signature under scope key");
    };
    assert_eq!(reason, UnreadableJournalReason::Authentication);
    assert!(
        discard_unreadable_journaled_principal_mutation(
            &mut db,
            &scope,
            &alice.dsa_pk,
            &record_id,
            true,
        )
        .unwrap()
    );
    assert_eq!(
        read_journaled_principal_mutation(&mut db, &scope, &alice.dsa_pk).unwrap(),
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
    let mut client_2fa = admin_client(&mut http_2fa, &clock);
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
            error: SyncError::TwoFactorRequired { .. }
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
    let mut client_no_hook = admin_client(&mut http_no_hook, &clock);
    let no_hook_err = client_no_hook.get_json("/test", true).unwrap_err();
    assert!(matches!(
        no_hook_err,
        SyncError::PreparationExhausted {
            attempts: 1,
            retry_after_ms: Some(60_000),
            ..
        }
    ));

    // 3. 202 followed by ambiguous 503 (without rollback proof) -> AmbiguousPreparationOutcome.
    let mut http_amb = ScriptedHttp::new(vec![
        prep_202.clone(),
        json_resp(503, &json!({ "error": "upstream interrupted" })),
    ]);
    let mut client_amb = admin_client(&mut http_amb, &clock);
    client_amb.set_preparation_wait_hook(|_| {});
    assert!(matches!(
        client_amb.get_json("/test", true),
        Err(SyncError::AmbiguousPreparationOutcome(_))
    ));

    // 4. Exhausting max_preparation_attempts with wait hook -> PreparationExhausted { attempts: 2 }.
    let mut http_ex = ScriptedHttp::new(vec![prep_202.clone(), prep_202]);
    let mut client_ex = admin_client(&mut http_ex, &clock);
    client_ex.set_max_preparation_attempts(2);
    client_ex.set_preparation_wait_hook(|_| {});
    assert!(matches!(
        client_ex.get_json("/test", true),
        Err(SyncError::PreparationExhausted { attempts: 2, .. })
    ));
}

#[path = "admin_policy_journal_restored_tests.rs"]
mod restored;
