#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Tests for directory-aware superseded bundle pruning and in-flight cache-clear
//! resilience during resumed policy history walks.

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::admin_policy_history_resume_security_tests::build_three_version_org_chain_for;
use super::admin_policy_history_tests::{
    ALICE, AdminHistoryFixture, BOB, GROUP_ID, HistoryFetchTarget, NOW_EPOCH_MS, ORG_ID, SIGNED_AT,
    chain_entry, fetch_principal_history_scripted, history_page_json, wire_principal_bundle,
};
use super::admin_policy_tests::{TestIdentityKeys, plain_group_update_ctx, snapshot_from_output};
use super::count_table_rows;
use crate::admin::group_commit::directory_member_identity;
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource,
    load_verified_principal_history_entry,
};
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_types::{PrincipalGrantEntry, SignedPrincipalPolicyOutput};
use crate::sync::SyncError;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use crate::test_support::TestRng;

#[test]
fn pruning_preserves_directory_cited_group_bundle_until_organization_advances() {
    let mut fx = AdminHistoryFixture::new("admin-hist-prune-dir-cited", "prune.db", 78, 0xA9);
    let (o1, o2, _) =
        build_three_version_org_chain_for(&mut fx.rng, &fx.alice, &fx.g1, &fx.g2, &fx.g3);

    // 1. Store ORG v1 (citing GROUP v1) and GROUP v1.
    let org_t0 = HistoryFetchTarget::org(&fx.signers, None, NOW_EPOCH_MS);
    let _ = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(
            200,
            &wire_principal_bundle("organization", ORG_ID, &o1, &[], 0, None),
        )],
        &org_t0,
    )
    .0
    .unwrap();
    let grp_t1 = HistoryFetchTarget::group(
        &fx.signers,
        Some(&fx.g1.head.state_hash),
        NOW_EPOCH_MS + 1000,
    );
    let _ = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(
            200,
            &wire_principal_bundle("group", GROUP_ID, &fx.g1, &[], 0, None),
        )],
        &grp_t1,
    )
    .0
    .unwrap();

    // 2. Advance GROUP to v2 while ORG stays at v1: GROUP v1 must remain so
    //    `directory_member_identity` still resolves Alice against ORG v1's directory.
    let grp_t2 = HistoryFetchTarget::group(
        &fx.signers,
        Some(&fx.g2.head.state_hash),
        NOW_EPOCH_MS + 2000,
    );
    let _ = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(
            200,
            &wire_principal_bundle("group", GROUP_ID, &fx.g2, &[], 1, None),
        )],
        &grp_t2,
    )
    .0
    .unwrap();
    assert_eq!(
        directory_member_identity(&mut fx.db, ORG_ID, ALICE).unwrap(),
        Some(fx.alice.projection("admin").identity_bundle_fingerprint)
    );
    assert_eq!(count_table_rows(&mut fx.db, "principal_policy_bundles"), 3); // ORG v1 + GROUP v1 + GROUP v2

    // 3. Advance ORG to v2 (now citing GROUP v2): superseded GROUP v1 is pruned.
    let org_t3 = HistoryFetchTarget::org(&fx.signers, None, NOW_EPOCH_MS + 3000);
    let _ = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(
            200,
            &wire_principal_bundle("organization", ORG_ID, &o2, &[chain_entry(&o1)], 0, None),
        )],
        &org_t3,
    )
    .0
    .unwrap();
    assert_eq!(count_table_rows(&mut fx.db, "principal_policy_bundles"), 2); // ORG v2 + GROUP v2
    assert_eq!(
        directory_member_identity(&mut fx.db, ORG_ID, BOB).unwrap(),
        Some(fx.bob.projection("member").identity_bundle_fingerprint)
    );
}

#[test]
fn resumed_walk_rewrites_all_entries_if_cache_cleared_in_flight() {
    let mut fx = AdminHistoryFixture::new("admin-hist-inflight-clear", "inflight.db", 79, 0xAA);

    let page_v2 = history_page_json(&fx.g2, &[chain_entry(&fx.g1)], 0, None);
    let seed_target =
        HistoryFetchTarget::group(&fx.signers, Some(&fx.g2.head.state_hash), NOW_EPOCH_MS);
    let _ = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(200, &page_v2)],
        &seed_target,
    )
    .0
    .unwrap();

    // Start a resumed step for v3 (requests afterVersion=2).
    let mut step = PolicyHistoryReadStep::new(PolicyHistoryRead {
        organization_id: ORG_ID.to_owned(),
        principal_type: "group".to_owned(),
        principal_id: GROUP_ID.to_owned(),
        source: PolicyHistorySource::Principal {
            pinned_state_hash: Some(fx.g3.head.state_hash.clone()),
            stage_id: None,
        },
        signers: fx.signers.to_vec(),
        external_authority: None,
        expected_references: Vec::new(),
        now_epoch_ms: NOW_EPOCH_MS + 1000,
    });
    let VerifiedReadProgress::Get(path) = step
        .step(&mut fx.db, "https://api.tearleads.test", SIGNED_AT, None)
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
        fx.db
            .exec(&SqlQuery {
                sql: format!(r#"DELETE FROM "{table}""#),
                bindings: Vec::new(),
            })
            .unwrap();
    }

    let delta_v3 = history_page_json(&fx.g3, &[], 2, None);
    let VerifiedReadProgress::Done(sum) = step
        .step(
            &mut fx.db,
            "https://api.tearleads.test",
            SIGNED_AT,
            Some(Ok(delta_v3)),
        )
        .unwrap()
    else {
        panic!("expected Done");
    };
    assert_eq!(sum.tree_size, 3);
    assert_eq!(count_table_rows(&mut fx.db, "principal_history_entries"), 3);
    for head in [&fx.g1.head, &fx.g2.head, &fx.g3.head] {
        let _ = load_verified_principal_history_entry(&mut fx.db, head, None, None).unwrap();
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
        &plain_group_update_ctx(&s1, SIGNED_AT),
        "ctr-fork",
        "read",
    )
    .unwrap();
    let s2_fork = snapshot_from_output(
        &g2_fork,
        vec![alice.projection("admin")],
        vec![PrincipalGrantEntry {
            container_id: "ctr-fork".to_owned(),
            access_level: "read".to_owned(),
        }],
    );
    build_set_group_container_grant_policy(
        rng,
        &alice.signer(),
        &plain_group_update_ctx(&s2_fork, SIGNED_AT),
        "ctr-fork",
        "write",
    )
    .unwrap()
}

#[test]
fn unpinned_multipage_advanced_head_resumes_at_prefix_and_refuses_fork() {
    let mut fx = AdminHistoryFixture::new("admin-hist-unpinned-advance", "advance.db", 80, 0xAB);

    let seed_target =
        HistoryFetchTarget::group(&fx.signers, Some(&fx.g2.head.state_hash), NOW_EPOCH_MS);
    let _ = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(
            200,
            &history_page_json(&fx.g2, &[chain_entry(&fx.g1)], 0, None),
        )],
        &seed_target,
    )
    .0
    .unwrap();

    // 1. Fork after page 1: page 1 overlaps on v1 with head at forked v3' whose
    //    prevStateHash does NOT chain from local v2.
    let g3_fork = build_forked_group_v3(&mut fx.rng, &fx.alice, &fx.g1);
    let fork_target = HistoryFetchTarget::group(&fx.signers, None, NOW_EPOCH_MS + 1000);
    let (fork_res, fork_urls) = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![
            json_resp(
                200,
                &history_page_json(&g3_fork, &[chain_entry(&fx.g1)], 0, Some(1)),
            ),
            json_resp(200, &history_page_json(&g3_fork, &[], 2, None)),
        ],
        &fork_target,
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
    let ok_target = HistoryFetchTarget::group(&fx.signers, None, NOW_EPOCH_MS + 2000);
    let (ok_res, ok_urls) = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![
            json_resp(
                200,
                &history_page_json(&fx.g3, &[chain_entry(&fx.g1)], 0, Some(1)),
            ),
            json_resp(200, &history_page_json(&fx.g3, &[], 2, None)),
        ],
        &ok_target,
    );
    let sum = ok_res.unwrap();
    assert_eq!(ok_urls.len(), 2);
    assert!(ok_urls[1].contains("afterVersion=2"));
    assert_eq!(sum.tree_size, 3);
    for head in [&fx.g1.head, &fx.g2.head, &fx.g3.head] {
        let _ = load_verified_principal_history_entry(&mut fx.db, head, None, None).unwrap();
    }
}
