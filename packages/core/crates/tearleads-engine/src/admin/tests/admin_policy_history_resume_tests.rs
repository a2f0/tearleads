#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Unit and security tests for format-v2 resumable Merkle frontier progress,
//! incremental O(delta) verification, fail-safe recovery on cache corruption,
//! rollback/equivocation preservation on 400 fallback, and unified writer
//! persistence into `principal_history_*` and `organization_policy_directories`.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::principal_history::get_principal_history_prefix;

use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, ORG_ID, SIGNED_AT, admin_client, build_three_version_group_chain,
    chain_entry, wire_state,
};
use super::admin_policy_tests::{TestIdentityKeys, snapshot_from_output};
use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, fetch_and_verify_principal_policy_history,
    load_verified_principal_history_entry, principal_history_scope_id,
};
use crate::admin::policy_history_resume::parse_history_prefix_progress_v2;
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput,
    build_add_group_member_policy, build_initial_group_policy,
};
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const NOW_EPOCH_MS: i64 = 1_765_000_000_000;

pub(crate) fn count_rows<S: StoragePort + ?Sized>(db: &mut S, table: &str) -> i64 {
    let res = db
        .exec(&SqlQuery {
            sql: format!(r#"SELECT COUNT(*) AS n FROM "{table}""#),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows[0].columns.get("n") {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("expected integer count for {table}, got {other:?}"),
    }
}

/// Builds a 20-version group chain where v1..=v19 are signed by Alice (v19 adds Bob
/// as admin) and v20 is signed solely by Bob.
fn build_twenty_version_handoff_chain(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> Vec<SignedPrincipalPolicyOutput> {
    let mut chain = Vec::with_capacity(20);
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
    chain.push(g1);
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
            &GroupPolicyUpdateContext {
                current: &snap,
                external_authority: None,
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            "ctr-shared",
            level,
        )
        .unwrap();
        chain.push(next);
    }
    let snap18 = snapshot_from_output(
        chain.last().unwrap(),
        vec![alice.projection("admin")],
        vec![crate::admin::policy_types::PrincipalGrantEntry {
            container_id: "ctr-shared".to_owned(),
            access_level: "read".to_owned(),
        }],
    );
    let g19 = build_add_group_member_policy(
        rng,
        &alice.signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &snap18,
                external_authority: None,
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            target_member: &bob.projection("admin"),
            target_encryption: &bob.target(1),
            current_member_targets: &[alice.target(1)],
            signer_encryption_secret_key: Some(&alice.kem_sk),
        },
    )
    .unwrap();
    chain.push(g19);
    let snap19 = snapshot_from_output(
        chain.last().unwrap(),
        vec![alice.projection("admin"), bob.projection("admin")],
        vec![crate::admin::policy_types::PrincipalGrantEntry {
            container_id: "ctr-shared".to_owned(),
            access_level: "read".to_owned(),
        }],
    );
    let g20 = build_set_group_container_grant_policy(
        rng,
        &bob.signer(),
        &GroupPolicyUpdateContext {
            current: &snap19,
            external_authority: None,
            signed_at: SIGNED_AT,
            container_mutations: None,
        },
        "ctr-shared",
        "write",
    )
    .unwrap();
    chain.push(g20);
    chain
}

pub(crate) fn signer_key(id: &str, keys: &TestIdentityKeys) -> PrincipalPolicySignerKey {
    PrincipalPolicySignerKey {
        user_id: id.to_owned(),
        signing_key_fingerprint: keys.dsa_fp.clone(),
        signing_public_key: keys.dsa_pk.clone(),
    }
}

#[test]
fn incremental_resume_v19_to_v20_verifies_only_delta_signature_and_persists_delta_rows() {
    let dir = TempTestDir::new("admin-hist-resume-v19-v20");
    let mut db = open_chacha_db(&dir, "resume.db", 71);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xA1);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let chain = build_twenty_version_handoff_chain(&mut rng, &alice, &bob);
    let alice_only = [signer_key(ALICE, &alice)];
    let bob_only = [signer_key(BOB, &bob)];

    // 1. Seed verified v1..=v19 (all signed by Alice).
    let prev_1_to_18: Vec<Value> = chain[..18].iter().map(chain_entry).collect();
    let v19 = &chain[18];
    let page_v19 = json!({
        "currentState": wire_state(v19),
        "currentProjection": v19.request_json["projection"],
        "currentGrants": v19.request_json["grants"],
        "previousStates": prev_1_to_18,
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });
    let mut http1 = ScriptedHttp::new(vec![json_resp(200, &page_v19)]);
    let mut client1 = admin_client(&mut http1, &clock);
    let sum19 = fetch_and_verify_principal_policy_history(
        &mut db,
        &mut client1,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: Some(&v19.head.state_hash),
            signers: &alice_only,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms: NOW_EPOCH_MS,
            stage_id: None,
        },
    )
    .unwrap();
    assert_eq!(sum19.tree_size, 19);
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 19);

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
    let delta_page_v20 = json!({
        "currentState": wire_state(v20),
        "currentProjection": v20.request_json["projection"],
        "currentGrants": v20.request_json["grants"],
        "previousStates": [],
        "historyPage": { "afterVersion": 19, "nextAfterVersion": Value::Null },
    });
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &delta_page_v20)]);
    let mut client2 = admin_client(&mut http2, &clock);
    let sum20 = fetch_and_verify_principal_policy_history(
        &mut db,
        &mut client2,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: Some(&v20.head.state_hash),
            signers: &bob_only,
            external_authority: None,
            expected_references: std::slice::from_ref(&chain[4].head),
            now_iso: SIGNED_AT,
            now_epoch_ms: NOW_EPOCH_MS + 1000,
            stage_id: None,
        },
    )
    .unwrap();
    drop(client2);
    assert!(
        http2.seen[0].url.contains("afterVersion=19"),
        "expected delta resume afterVersion=19, got {}",
        http2.seen[0].url
    );
    assert_eq!(sum20.pages_fetched, 1);
    assert_eq!(sum20.tree_size, 20);
    assert_eq!(sum20.entries.len(), 20);
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 20);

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

pub(crate) fn fetch_group_pinned(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    responses: Vec<tearleads_client::ports::HttpResponse>,
    pin: &str,
    signers: &[PrincipalPolicySignerKey],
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
            pinned_state_hash: Some(pin),
            signers,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms,
            stage_id: None,
        },
    );
    drop(client);
    let urls = http.seen.into_iter().map(|r| r.url).collect();
    (res, urls)
}

#[test]
fn corrupt_prefix_frontier_leaf_or_node_falls_back_to_genesis_and_repairs() {
    let dir = TempTestDir::new("admin-hist-corrupt-fallback");
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xA2);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = [signer_key(ALICE, &alice)];
    let scope_id = principal_history_scope_id("group", GROUP_ID);
    let full_page = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [chain_entry(&g1), chain_entry(&g2)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });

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
                g3.head.state_hash,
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
        let mut db = open_chacha_db(&dir, &format!("{label}.db"), 72);
        let (seed, _) = fetch_group_pinned(
            &mut db,
            &clock,
            vec![json_resp(200, &full_page)],
            &g3.head.state_hash,
            &signers,
            NOW_EPOCH_MS,
        );
        let _ = seed.unwrap();
        db.exec(&SqlQuery {
            sql: corrupt_sql,
            bindings: Vec::new(),
        })
        .unwrap();

        let (rec, urls) = fetch_group_pinned(
            &mut db,
            &clock,
            vec![json_resp(200, &full_page)],
            &g3.head.state_hash,
            &signers,
            NOW_EPOCH_MS + 2000,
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
        for head in [&g1.head, &g2.head, &g3.head] {
            let _ = load_verified_principal_history_entry(&mut db, head, None, None)
                .unwrap_or_else(|e| panic!("{label}: proof failed after repair: {e:?}"));
        }
    }
}
