#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};

use super::admin_policy_tests::{TestIdentityKeys, snapshot_from_output};
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, PrincipalHistoryFetchRequest,
    fetch_and_verify_principal_policy_history, load_verified_principal_history_entry,
    principal_history_scope_id,
};
use crate::admin::policy_history_org::{
    diff_organization_group_heads, diff_principal_projection_members,
    fetch_organization_policy_history_page,
};
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    build_add_group_member_policy, build_initial_group_policy, build_initial_organization_policy,
};
use crate::admin::policy_types::{PrincipalGrantEntry, PrincipalHeadRef};
use crate::sync::SyncError;
use crate::sync::http::SessionContext;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::verified_read::run_verified_read;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const MEMBER_GRP: &str = "33333333-3333-4333-8333-333333333333";
pub(crate) const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub(crate) const SIGNED_AT: &str = "2026-04-01T12:00:00.000Z";

pub(crate) fn admin_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> AdminHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = AdminHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok-hist".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

pub(crate) fn wire_state(out: &crate::admin::policy_types::SignedPrincipalPolicyOutput) -> Value {
    let mut st = out.request_json["state"].clone();
    st.as_object_mut().unwrap().insert(
        "stateHash".to_owned(),
        Value::String(out.head.state_hash.clone()),
    );
    st
}

pub(crate) fn chain_entry(out: &crate::admin::policy_types::SignedPrincipalPolicyOutput) -> Value {
    json!({
        "state": wire_state(out),
        "projection": out.request_json["projection"],
        "grants": out.request_json["grants"],
    })
}

pub(crate) fn build_three_version_group_chain(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> (
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
) {
    let g1 = build_initial_group_policy(
        rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: GROUP_ID,
            payload_ciphertext: "ct-grp",
            initial_projection: &[alice.projection("admin")],
            initial_member_targets: &[alice.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let s1 = snapshot_from_output(&g1, vec![alice.projection("admin")], vec![]);
    let g2 = build_add_group_member_policy(
        rng,
        &alice.signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &s1,
                external_authority: None,
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            target_member: &bob.projection("member"),
            target_encryption: &bob.target(1),
            current_member_targets: &[alice.target(1)],
            signer_encryption_secret_key: Some(&alice.kem_sk),
        },
    )
    .unwrap();
    let s2 = snapshot_from_output(
        &g2,
        vec![alice.projection("admin"), bob.projection("member")],
        vec![],
    );
    let g3 = build_set_group_container_grant_policy(
        rng,
        &alice.signer(),
        &GroupPolicyUpdateContext {
            current: &s2,
            external_authority: None,
            signed_at: SIGNED_AT,
            container_mutations: None,
        },
        "ctr-shared",
        "read",
    )
    .unwrap();
    let _ = PrincipalGrantEntry {
        container_id: "ctr-shared".to_owned(),
        access_level: "read".to_owned(),
    };
    (g1, g2, g3)
}

#[test]
fn paged_principal_history_verifies_merkle_proofs_and_rejects_tampering() {
    let dir = TempTestDir::new("admin-hist");
    let mut db = open_chacha_db(&dir, "hist.db", 41);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(51);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = [PrincipalPolicySignerKey {
        user_id: ALICE.to_owned(),
        signing_key_fingerprint: alice.dsa_fp.clone(),
        signing_public_key: alice.dsa_pk.clone(),
    }];

    let page1 = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [chain_entry(&g1), chain_entry(&g2)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": 2 },
    });
    let page2 = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [],
        "historyPage": { "afterVersion": 2, "nextAfterVersion": Value::Null },
    });

    let mut http = ScriptedHttp::new(vec![json_resp(200, &page1), json_resp(200, &page2)]);
    let mut client = admin_client(&mut http, &clock);
    let summary = fetch_and_verify_principal_policy_history(
        &mut db,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: Some(&g3.head.state_hash),
            signers: &signers,
            external_authority: None,
            expected_references: std::slice::from_ref(&g2.head),
            now_iso: SIGNED_AT,
            now_epoch_ms: 1_765_000_000_000,
            stage_id: Some("stage-1"),
        },
    )
    .unwrap();
    assert_eq!(summary.pages_fetched, 2);
    assert_eq!(summary.tree_size, 3);
    assert_eq!(summary.head, g3.head);

    // Checkpoint advanced to v3.
    let cp = get_principal_policy_checkpoint(&mut db, "group", GROUP_ID)
        .unwrap()
        .unwrap();
    assert!(matches!(
        cp.pin,
        PrincipalPolicyPin::Pinned { version: 3, .. }
    ));

    // Merkle inclusion proof succeeds for EVERY version (v1, v2, v3).
    for head in [&g1.head, &g2.head, &g3.head] {
        let verified = load_verified_principal_history_entry(&mut db, head, None, None).unwrap();
        assert_eq!(verified["state"]["version"].as_u64(), Some(head.version));
    }
    assert_merkle_tamper_and_rollback_refusals(
        &mut db,
        &clock,
        &signers,
        &g1,
        &g2,
        &summary.index_root_hash,
    );
}

fn assert_merkle_tamper_and_rollback_refusals(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    signers: &[PrincipalPolicySignerKey],
    g1: &crate::admin::policy_types::SignedPrincipalPolicyOutput,
    g2: &crate::admin::policy_types::SignedPrincipalPolicyOutput,
    index_root_hash: &str,
) {
    let scope_id = principal_history_scope_id("group", GROUP_ID);
    let mut bad_entry = chain_entry(g2);
    bad_entry["projection"] = json!([]);
    db.exec(&SqlQuery {
        sql: "UPDATE principal_history_entries SET entry_json = ?1 WHERE scope_id = ?2 AND entry_json LIKE '%\"version\":2%'".to_owned(),
        bindings: vec![
            SqlValue::Text(serde_json::to_string(&bad_entry).unwrap()),
            SqlValue::Text(scope_id.clone()),
        ],
    })
    .unwrap();
    assert!(load_verified_principal_history_entry(db, &g2.head, None, None).is_err());

    db.exec(&SqlQuery {
        sql: "UPDATE principal_history_nodes SET left_hash = ?1 WHERE scope_id = ?2 AND hash = ?3"
            .to_owned(),
        bindings: vec![
            SqlValue::Text("0".repeat(64)),
            SqlValue::Text(scope_id),
            SqlValue::Text(index_root_hash.to_owned()),
        ],
    })
    .unwrap();
    assert!(matches!(
        load_verified_principal_history_entry(db, &g1.head, None, None),
        Err(SyncError::Keying(_))
    ));

    let rollback_page = json!({
        "currentState": wire_state(g2),
        "currentProjection": g2.request_json["projection"],
        "currentGrants": g2.request_json["grants"],
        "previousStates": [chain_entry(g1)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });
    let mut http_rb = ScriptedHttp::new(vec![json_resp(200, &rollback_page)]);
    let mut client_rb = admin_client(&mut http_rb, clock);
    assert!(
        fetch_and_verify_principal_policy_history(
            db,
            &mut client_rb,
            &PrincipalHistoryFetchRequest {
                organization_id: ORG_ID,
                principal_type: "group",
                principal_id: GROUP_ID,
                pinned_state_hash: Some(&g2.head.state_hash),
                signers,
                external_authority: None,
                expected_references: &[],
                now_iso: SIGNED_AT,
                now_epoch_ms: 1_765_000_000_000,
                stage_id: None,
            },
        )
        .is_err()
    );
}

#[test]
fn projection_history_needs_its_state_and_org_policy_history_diffs() {
    let dir = TempTestDir::new("admin-proj-hist");
    let mut db = open_chacha_db(&dir, "proj.db", 42);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(61);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = [PrincipalPolicySignerKey {
        user_id: ALICE.to_owned(),
        signing_key_fingerprint: alice.dsa_fp.clone(),
        signing_public_key: alice.dsa_pk.clone(),
    }];

    // A page without its state is refused, although its entries are fine.
    let mut read_page = |state: Value| {
        let page = json!({
            "currentState": state,
            "currentProjection": g3.request_json["projection"],
            "currentGrants": g3.request_json["grants"],
            "previousStates": [chain_entry(&g1), chain_entry(&g2)],
            "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
        });
        let mut http = ScriptedHttp::new(vec![json_resp(200, &page)]);
        let mut client = admin_client(&mut http, &clock);
        let mut step = PolicyHistoryReadStep::new(PolicyHistoryRead {
            organization_id: ORG_ID.to_owned(),
            principal_type: "group".to_owned(),
            principal_id: GROUP_ID.to_owned(),
            source: PolicyHistorySource::Projection {
                grant: "opaque-grant-token".to_owned(),
            },
            signers: signers.to_vec(),
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: 1_765_000_000_000,
        });
        let read = run_verified_read(&mut step, &mut db, client.as_sync_client_mut(), SIGNED_AT);
        drop(client);
        assert!(http.seen[0].url.contains("grant=opaque-grant-token"));
        read
    };
    let refused = read_page(Value::Null).unwrap_err();
    assert!(refused.to_string().contains("missing currentState"));
    assert_eq!(read_page(wire_state(&g3)).unwrap().tree_size, 3);
    assert_org_policy_history_and_diffs(&mut rng, &clock, &alice, &bob, &g1, &g3);
}

fn assert_org_policy_history_and_diffs(
    rng: &mut TestRng,
    clock: &FixedClock,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
    g1: &crate::admin::policy_types::SignedPrincipalPolicyOutput,
    g3: &crate::admin::policy_types::SignedPrincipalPolicyOutput,
) {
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
            admin_group_id: GROUP_ID,
            member_group_id: MEMBER_GRP,
            group_heads: &[g1.head.clone(), mem1.head],
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(1),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let org_hist_resp = json!({
        "organizationId": ORG_ID,
        "stateHash": org1.head.state_hash,
        "beforeVersion": 2,
        "nextBeforeVersion": Value::Null,
        "evidence": {
            "organization": { "head": org1.head.to_json(), "grant": "grant-org" },
            "organizationPayloads": [{
                "reference": org1.head.to_json(),
                "payload": {
                    "ciphertext": org1.request_json["encryptedPayload"]["ciphertext"],
                },
            }],
            "groups": [{ "head": g1.head.to_json(), "grant": "grant-grp" }],
        },
    });
    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &org_hist_resp)]);
    let mut client2 = admin_client(&mut http2, clock);
    let page = fetch_organization_policy_history_page(
        &mut db,
        &mut client2,
        ORG_ID,
        &org1.head.state_hash,
        Some(2),
    )
    .unwrap();
    assert_eq!(page.organization_payloads.len(), 1);
    assert_eq!(
        page.organization_payloads[0].descriptor.group_heads.len(),
        2
    );

    let mdiff = diff_principal_projection_members(
        &[alice.projection("admin")],
        &[alice.projection("member"), bob.projection("member")],
    );
    assert_eq!(mdiff.added.len(), 1);
    assert_eq!(
        mdiff.role_changed,
        vec![(ALICE.to_owned(), "admin".to_owned(), "member".to_owned())]
    );

    let gdiff = diff_organization_group_heads(
        std::slice::from_ref(&g1.head),
        std::slice::from_ref(&g3.head),
    );
    assert_eq!(gdiff.updated.len(), 1);
    let _ = PrincipalHeadRef::to_json;
}
