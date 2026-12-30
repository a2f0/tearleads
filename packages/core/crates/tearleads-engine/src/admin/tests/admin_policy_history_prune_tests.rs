#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Tests for directory-aware superseded bundle pruning and in-flight cache-clear
//! resilience during resumed policy history walks.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::admin_policy_history_resume_security_tests::{
    build_three_version_org_chain_for, fetch_org_unpinned, wire_org_bundle,
};
use super::admin_policy_history_resume_tests::{
    NOW_EPOCH_MS, count_rows, fetch_group_pinned, signer_key,
};
use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, ORG_ID, SIGNED_AT, admin_client, build_three_version_group_chain,
    chain_entry, wire_state,
};
use super::admin_policy_tests::{TestIdentityKeys, snapshot_from_output};
use crate::admin::group_commit::directory_member_identity;
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, PrincipalHistoryFetchRequest,
    fetch_and_verify_principal_policy_history, load_verified_principal_history_entry,
};
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_mutations_ops::GroupPolicyUpdateContext;
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::sync::SyncError;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn wire_group_bundle(
    out: &SignedPrincipalPolicyOutput,
    previous: &[Value],
    after_version: u64,
) -> Value {
    json!({
        "currentState": wire_state(out),
        "currentProjection": out.request_json["projection"],
        "currentGrants": out.request_json["grants"],
        "currentPayload": {
            "principalType": "group",
            "principalId": GROUP_ID,
            "stateHash": out.head.state_hash,
            "ciphertext": out.request_json["encryptedPayload"]["ciphertext"],
        },
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": GROUP_ID,
            "epoch": out.head.key_epoch,
            "stateHash": out.head.state_hash,
            "envelopes": out.request_json["memberEnvelopes"],
        },
        "previousStates": previous,
        "historyPage": { "afterVersion": after_version, "nextAfterVersion": Value::Null },
    })
}

#[test]
fn pruning_preserves_directory_cited_group_bundle_until_organization_advances() {
    let dir = TempTestDir::new("admin-hist-prune-dir-cited");
    let mut db = open_chacha_db(&dir, "prune.db", 78);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xA9);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let (o1, o2, _) = build_three_version_org_chain_for(&mut rng, &alice, &g1, &g2, &g3);
    let signers = [signer_key(ALICE, &alice)];

    // 1. Store ORG v1 (citing GROUP v1) and GROUP v1.
    let _ = fetch_org_unpinned(
        &mut db,
        &clock,
        vec![json_resp(200, &wire_org_bundle(&o1, &[], 0, None))],
        &signers,
        NOW_EPOCH_MS,
    )
    .0
    .unwrap();
    let _ = fetch_group_pinned(
        &mut db,
        &clock,
        vec![json_resp(200, &wire_group_bundle(&g1, &[], 0))],
        &g1.head.state_hash,
        &signers,
        NOW_EPOCH_MS + 1000,
    )
    .0
    .unwrap();

    // 2. Advance GROUP to v2 while ORG stays at v1: GROUP v1 must remain so
    //    `directory_member_identity` still resolves Alice against ORG v1's directory.
    let _ = fetch_group_pinned(
        &mut db,
        &clock,
        vec![json_resp(200, &wire_group_bundle(&g2, &[], 1))],
        &g2.head.state_hash,
        &signers,
        NOW_EPOCH_MS + 2000,
    )
    .0
    .unwrap();
    assert_eq!(
        directory_member_identity(&mut db, ORG_ID, ALICE).unwrap(),
        Some(alice.projection("admin").identity_bundle_fingerprint)
    );
    assert_eq!(count_rows(&mut db, "principal_policy_bundles"), 3); // ORG v1 + GROUP v1 + GROUP v2

    // 3. Advance ORG to v2 (now citing GROUP v2): superseded GROUP v1 is pruned.
    let _ = fetch_org_unpinned(
        &mut db,
        &clock,
        vec![json_resp(
            200,
            &wire_org_bundle(&o2, &[chain_entry(&o1)], 0, None),
        )],
        &signers,
        NOW_EPOCH_MS + 3000,
    )
    .0
    .unwrap();
    assert_eq!(count_rows(&mut db, "principal_policy_bundles"), 2); // ORG v2 + GROUP v2
    assert_eq!(
        directory_member_identity(&mut db, ORG_ID, BOB).unwrap(),
        Some(bob.projection("member").identity_bundle_fingerprint)
    );
}

#[test]
fn resumed_walk_rewrites_all_entries_if_cache_cleared_in_flight() {
    let dir = TempTestDir::new("admin-hist-inflight-clear");
    let mut db = open_chacha_db(&dir, "inflight.db", 79);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xAA);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = [signer_key(ALICE, &alice)];

    let page_v2 = json!({
        "currentState": wire_state(&g2),
        "currentProjection": g2.request_json["projection"],
        "currentGrants": g2.request_json["grants"],
        "previousStates": [chain_entry(&g1)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });
    let _ = fetch_group_pinned(
        &mut db,
        &clock,
        vec![json_resp(200, &page_v2)],
        &g2.head.state_hash,
        &signers,
        NOW_EPOCH_MS,
    )
    .0
    .unwrap();

    // Start a resumed step for v3 (requests afterVersion=2).
    let mut step = PolicyHistoryReadStep::new(PolicyHistoryRead {
        organization_id: ORG_ID.to_owned(),
        principal_type: "group".to_owned(),
        principal_id: GROUP_ID.to_owned(),
        source: PolicyHistorySource::Principal {
            pinned_state_hash: Some(g3.head.state_hash.clone()),
            stage_id: None,
        },
        signers: signers.to_vec(),
        external_authority: None,
        expected_references: Vec::new(),
        now_epoch_ms: NOW_EPOCH_MS + 1000,
    });
    let VerifiedReadProgress::Get(path) = step
        .step(&mut db, "https://api.tearleads.test", SIGNED_AT, None)
        .unwrap()
    else {
        panic!("expected GET");
    };
    assert!(path.contains("afterVersion=2"), "{path}");

    // Simulate an in-flight policy cache clear (checkpoint remains intact).
    for table in [
        "principal_history_prefixes",
        "principal_history_entries",
        "principal_history_nodes",
    ] {
        db.exec(&SqlQuery {
            sql: format!(r#"DELETE FROM "{table}""#),
            bindings: Vec::new(),
        })
        .unwrap();
    }

    let delta_v3 = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [],
        "historyPage": { "afterVersion": 2, "nextAfterVersion": Value::Null },
    });
    let VerifiedReadProgress::Done(sum) = step
        .step(
            &mut db,
            "https://api.tearleads.test",
            SIGNED_AT,
            Some(Ok(delta_v3)),
        )
        .unwrap()
    else {
        panic!("expected Done");
    };
    assert_eq!(sum.tree_size, 3);
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 3);
    for head in [&g1.head, &g2.head, &g3.head] {
        let _ = load_verified_principal_history_entry(&mut db, head, None, None).unwrap();
    }
}

fn build_forked_group_v3(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    g1: &SignedPrincipalPolicyOutput,
) -> SignedPrincipalPolicyOutput {
    let s1 = snapshot_from_output(g1, vec![alice.projection("admin")], Vec::new());
    let g2_fork = build_set_group_container_grant_policy(
        rng,
        &alice.signer(),
        &GroupPolicyUpdateContext {
            current: &s1,
            external_authority: None,
            signed_at: SIGNED_AT,
            container_mutations: None,
        },
        "ctr-fork",
        "read",
    )
    .unwrap();
    let s2_fork = snapshot_from_output(
        &g2_fork,
        vec![alice.projection("admin")],
        vec![crate::admin::policy_types::PrincipalGrantEntry {
            container_id: "ctr-fork".to_owned(),
            access_level: "read".to_owned(),
        }],
    );
    build_set_group_container_grant_policy(
        rng,
        &alice.signer(),
        &GroupPolicyUpdateContext {
            current: &s2_fork,
            external_authority: None,
            signed_at: SIGNED_AT,
            container_mutations: None,
        },
        "ctr-fork",
        "write",
    )
    .unwrap()
}

fn fetch_group_unpinned(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    responses: Vec<tearleads_client::ports::HttpResponse>,
    signers: &[crate::sync::principal_sync::PrincipalPolicySignerKey],
    now_epoch_ms: i64,
) -> (
    Result<crate::admin::policy_history::VerifiedPrincipalHistorySummary, SyncError>,
    Vec<String>,
) {
    let mut http = ScriptedHttp::new(responses);
    let mut client = admin_client(&mut http, clock);
    let res = fetch_and_verify_principal_policy_history(
        db,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: None,
            signers,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms,
            stage_id: None,
        },
    );
    drop(client);
    (res, http.seen.into_iter().map(|r| r.url).collect())
}

#[test]
fn unpinned_multipage_advanced_head_resumes_at_prefix_and_refuses_fork() {
    let dir = TempTestDir::new("admin-hist-unpinned-advance");
    let mut db = open_chacha_db(&dir, "advance.db", 80);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xAB);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = [signer_key(ALICE, &alice)];

    let page_of =
        |head: &SignedPrincipalPolicyOutput, prev: &[Value], after: u64, next: Option<u64>| {
            json!({
                "currentState": wire_state(head),
                "currentProjection": head.request_json["projection"],
                "currentGrants": head.request_json["grants"],
                "previousStates": prev,
                "historyPage": { "afterVersion": after, "nextAfterVersion": next },
            })
        };
    let _ = fetch_group_pinned(
        &mut db,
        &clock,
        vec![json_resp(200, &page_of(&g2, &[chain_entry(&g1)], 0, None))],
        &g2.head.state_hash,
        &signers,
        NOW_EPOCH_MS,
    )
    .0
    .unwrap();

    // 1. Fork after page 1: page 1 overlaps on v1 with head at forked v3' whose
    //    prevStateHash does NOT chain from local v2.
    let g3_fork = build_forked_group_v3(&mut rng, &alice, &g1);
    let (fork_res, fork_urls) = fetch_group_unpinned(
        &mut db,
        &clock,
        vec![
            json_resp(200, &page_of(&g3_fork, &[chain_entry(&g1)], 0, Some(1))),
            json_resp(200, &page_of(&g3_fork, &[], 2, None)),
        ],
        &signers,
        NOW_EPOCH_MS + 1000,
    );
    assert_eq!(fork_urls.len(), 2);
    assert!(fork_urls[1].contains("afterVersion=2"));
    assert!(matches!(
        fork_res.unwrap_err(),
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::StalePredecessor)
    ));

    // 2. Honest multi-page advance: page 1 carries [v1] with nextAfterVersion=1
    //    and head v3 -> RequestNextPage jumps straight to afterVersion=2.
    let (ok_res, ok_urls) = fetch_group_unpinned(
        &mut db,
        &clock,
        vec![
            json_resp(200, &page_of(&g3, &[chain_entry(&g1)], 0, Some(1))),
            json_resp(200, &page_of(&g3, &[], 2, None)),
        ],
        &signers,
        NOW_EPOCH_MS + 2000,
    );
    let sum = ok_res.unwrap();
    assert_eq!(ok_urls.len(), 2);
    assert!(ok_urls[1].contains("afterVersion=2"));
    assert_eq!(sum.tree_size, 3);
    for head in [&g1.head, &g2.head, &g3.head] {
        let _ = load_verified_principal_history_entry(&mut db, head, None, None).unwrap();
    }
}
