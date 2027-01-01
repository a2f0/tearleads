#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Unit and security tests for format-v2 resumable Merkle frontier progress,
//! incremental O(delta) verification, fail-safe recovery on cache corruption,
//! rollback/equivocation preservation on 400 fallback, and unified writer
//! persistence into `principal_history_*` and `organization_policy_directories`.

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::principal_history::get_principal_history_prefix;

use super::admin_policy_history_tests::{
    ALICE, AdminHistoryFixture, BOB, GROUP_ID, HistoryFetchTarget, NOW_CLOCK_MS, NOW_EPOCH_MS,
    SIGNED_AT, chain_entry, fetch_principal_history_scripted, history_page_json,
};
use super::admin_policy_tests::{
    TestIdentityKeys, founder_add_group_member, founder_initial_group_policy,
    plain_group_update_ctx, snapshot_from_output,
};
use super::count_table_rows;
use crate::admin::policy_history::{
    load_verified_principal_history_entry, principal_history_scope_id,
};
use crate::admin::policy_history_resume::parse_history_prefix_progress_v2;
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_types::{PrincipalGrantEntry, SignedPrincipalPolicyOutput};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

/// Builds a 20-version group chain where v1..=v19 are signed by Alice (v19 adds Bob
/// as admin) and v20 is signed solely by Bob.
fn build_twenty_version_handoff_chain(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> Vec<SignedPrincipalPolicyOutput> {
    let mut chain = Vec::with_capacity(20);
    chain.push(founder_initial_group_policy(
        rng, alice, GROUP_ID, "ct-grp", SIGNED_AT,
    ));
    for step in 2..=18_usize {
        let prev = chain.last().unwrap();
        let snap = snapshot_from_output(prev, vec![alice.projection("admin")], Vec::new());
        let level = if step.is_multiple_of(2) {
            "read"
        } else {
            "write"
        };
        let next = build_set_group_container_grant_policy(
            rng,
            &alice.signer(),
            &plain_group_update_ctx(&snap, SIGNED_AT),
            "ctr-shared",
            level,
        )
        .unwrap();
        chain.push(next);
    }
    let read_grant = vec![PrincipalGrantEntry {
        container_id: "ctr-shared".to_owned(),
        access_level: "read".to_owned(),
    }];
    let snap18 = snapshot_from_output(
        chain.last().unwrap(),
        vec![alice.projection("admin")],
        read_grant.clone(),
    );
    let g19 = founder_add_group_member(rng, alice, &snap18, bob, "admin", SIGNED_AT);
    chain.push(g19);
    let snap19 = snapshot_from_output(
        chain.last().unwrap(),
        vec![alice.projection("admin"), bob.projection("admin")],
        read_grant,
    );
    let g20 = build_set_group_container_grant_policy(
        rng,
        &bob.signer(),
        &plain_group_update_ctx(&snap19, SIGNED_AT),
        "ctr-shared",
        "write",
    )
    .unwrap();
    chain.push(g20);
    chain
}

#[test]
fn incremental_resume_v19_to_v20_verifies_only_delta_signature_and_persists_delta_rows() {
    let dir = TempTestDir::new("admin-hist-resume-v19-v20");
    let mut db = open_chacha_db(&dir, "resume.db", 71);
    let clock = FixedClock(NOW_CLOCK_MS);
    let mut rng = TestRng(0xA1);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let chain = build_twenty_version_handoff_chain(&mut rng, &alice, &bob);
    let alice_only = [alice.signer_key()];
    let bob_only = [bob.signer_key()];

    // 1. Seed verified v1..=v19 (all signed by Alice).
    let prev_1_to_18: Vec<Value> = chain[..18].iter().map(chain_entry).collect();
    let v19 = &chain[18];
    let page_v19 = history_page_json(v19, &prev_1_to_18, 0, None);
    let target_v19 =
        HistoryFetchTarget::group(&alice_only, Some(&v19.head.state_hash), NOW_EPOCH_MS);
    let sum19 = fetch_principal_history_scripted(
        &mut db,
        &clock,
        vec![json_resp(200, &page_v19)],
        &target_v19,
    )
    .0
    .unwrap();
    assert_eq!(sum19.tree_size, 19);
    assert_eq!(count_table_rows(&mut db, "principal_history_entries"), 19);

    let scope_id = principal_history_scope_id("group", GROUP_ID);
    let prefix19 = get_principal_history_prefix(&mut db, &scope_id)
        .unwrap()
        .unwrap();
    let parsed19 = parse_history_prefix_progress_v2(&prefix19.progress)
        .expect("prefix progress must use format-v2 frontier JSON");
    assert_eq!(parsed19.version, 19);
    assert_eq!(parsed19.frontier.len(), 5);

    // 2. Advance v19 -> v20 supplying ONLY Bob's signer key (Alice's key is absent!).
    // If ANY of v1..=v19 were re-verified, ML-DSA-87 verification would fail with MissingDependency.
    let v20 = &chain[19];
    let delta_page_v20 = history_page_json(v20, &[], 19, None);
    let target_v20 =
        HistoryFetchTarget::group(&bob_only, Some(&v20.head.state_hash), NOW_EPOCH_MS + 1000)
            .with_expected_references(std::slice::from_ref(&chain[4].head));
    let (sum20, urls2) = fetch_principal_history_scripted(
        &mut db,
        &clock,
        vec![json_resp(200, &delta_page_v20)],
        &target_v20,
    );
    let sum20 = sum20.unwrap();
    assert!(
        urls2[0].contains("afterVersion=19"),
        "expected delta resume afterVersion=19, got {}",
        urls2[0]
    );
    assert_eq!(sum20.pages_fetched, 1);
    assert_eq!(sum20.tree_size, 20);
    assert_eq!(sum20.entries.len(), 20);
    assert_eq!(count_table_rows(&mut db, "principal_history_entries"), 20);

    // Every version v1..=v20 passes Merkle inclusion proof verification against the updated tree.
    for out in &chain {
        let verified = load_verified_principal_history_entry(&mut db, &out.head, None, None)
            .unwrap_or_else(|e| panic!("Merkle proof failed for v{}: {e:?}", out.head.version));
        assert_eq!(
            verified["state"]["version"].as_u64(),
            Some(out.head.version)
        );
    }
}

#[test]
fn corrupt_prefix_frontier_leaf_or_node_falls_back_to_genesis_and_repairs() {
    let ch = AdminHistoryFixture::new("admin-hist-corrupt-fallback", "seed.db", 72, 0xA2);
    let scope_id = principal_history_scope_id("group", GROUP_ID);
    let full_page = history_page_json(&ch.g3, &[chain_entry(&ch.g1), chain_entry(&ch.g2)], 0, None);

    for (label, corrupt_sql) in [
        (
            "legacy_v1_progress",
            format!(
                "UPDATE principal_history_prefixes SET progress = 'v3:{}' WHERE scope_id = '{scope_id}'",
                "a".repeat(64)
            ),
        ),
        (
            "corrupt_frontier_json",
            format!(
                r#"UPDATE principal_history_prefixes SET progress = '{{"format":2,"version":3,"stateHash":"{}","rootHash":"{}","lastLeafHash":"{}","frontier":["{}","{}"],"latestAuthority":null}}' WHERE scope_id = '{scope_id}'"#,
                ch.g3.head.state_hash,
                "b".repeat(64),
                "c".repeat(64),
                "d".repeat(64),
                "e".repeat(64)
            ),
        ),
        (
            "tampered_leaf_entry",
            format!(
                r#"UPDATE principal_history_entries SET entry_json = '{{"state":{{"version":2}}}}' WHERE scope_id = '{scope_id}' AND entry_json LIKE '%"version":2%'"#
            ),
        ),
        (
            "tampered_merkle_node",
            format!(
                "UPDATE principal_history_nodes SET left_hash = '{}' WHERE scope_id = '{scope_id}' AND left_hash IS NOT NULL",
                "0".repeat(64)
            ),
        ),
    ] {
        let mut db = ch.open_db(&format!("{label}.db"), 72);
        let seed_target =
            HistoryFetchTarget::group(&ch.signers, Some(&ch.g3.head.state_hash), NOW_EPOCH_MS);
        let _ = fetch_principal_history_scripted(
            &mut db,
            &ch.clock,
            vec![json_resp(200, &full_page)],
            &seed_target,
        )
        .0
        .unwrap();
        db.exec(&SqlQuery {
            sql: corrupt_sql,
            bindings: Vec::new(),
        })
        .unwrap();

        let rec_target = HistoryFetchTarget::group(
            &ch.signers,
            Some(&ch.g3.head.state_hash),
            NOW_EPOCH_MS + 2000,
        );
        let (rec, urls) = fetch_principal_history_scripted(
            &mut db,
            &ch.clock,
            vec![json_resp(200, &full_page)],
            &rec_target,
        );
        let recovered = rec.unwrap_or_else(|e| panic!("{label}: recovery failed: {e:?}"));
        assert!(
            urls[0].contains("afterVersion=0"),
            "{label}: expected afterVersion=0 fallback, got {}",
            urls[0]
        );
        assert_eq!(recovered.tree_size, 3, "{label}");
        let prefix_after = get_principal_history_prefix(&mut db, &scope_id)
            .unwrap()
            .unwrap();
        assert!(
            parse_history_prefix_progress_v2(&prefix_after.progress).is_some(),
            "{label}: expected repaired v2 progress"
        );
        for head in [&ch.g1.head, &ch.g2.head, &ch.g3.head] {
            let _ = load_verified_principal_history_entry(&mut db, head, None, None)
                .unwrap_or_else(|e| panic!("{label}: proof failed after repair: {e:?}"));
        }
    }
}
