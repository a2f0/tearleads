#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, MEMBER_GRP, ORG_ID, SIGNED_AT, admin_client,
    build_three_version_group_chain, chain_entry, wire_state,
};
use super::admin_policy_tests::TestIdentityKeys;
use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, fetch_and_verify_principal_policy_history,
    load_verified_principal_history_entry,
};
use crate::admin::policy_history_org::{
    fetch_organization_policy_history_page, verify_organization_directory_payload,
};
use crate::admin::policy_mutations_ops::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, build_initial_group_policy,
    build_initial_organization_policy,
};
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

struct ConflictingCheckpointStorage<'a, S: StoragePort + ?Sized> {
    inner: &'a mut S,
    conflicting_hash: String,
    injected: bool,
}

impl<S: StoragePort + ?Sized> StoragePort for ConflictingCheckpointStorage<'_, S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if !self.injected && query.sql.contains("SAVEPOINT advance_policy_cp") {
            self.injected = true;
            // Simulate a concurrent writer having already pinned a conflicting head at v3.
            self.inner.exec(&SqlQuery {
                sql: "UPDATE principal_policy_checkpoints SET version = 3, state_hash = ?1, updated_at = ?2 WHERE principal_type = 'group' AND principal_id = ?3".to_owned(),
                bindings: vec![
                    SqlValue::Text(self.conflicting_hash.clone()),
                    SqlValue::Text(SIGNED_AT.to_owned()),
                    SqlValue::Text(GROUP_ID.to_owned()),
                ],
            })?;
        }
        self.inner.exec(query)
    }
}

fn count_rows<S: StoragePort + ?Sized>(storage: &mut S, table: &str) -> i64 {
    let res = storage
        .exec(&SqlQuery {
            sql: format!("SELECT COUNT(*) AS cnt FROM {table}"),
            bindings: vec![],
        })
        .unwrap();
    match res.rows[0].columns.get("cnt").unwrap() {
        SqlValue::Integer(n) => *n,
        other => panic!("expected integer count, got {other:?}"),
    }
}

#[test]
fn policy_history_rejects_pinned_head_mismatch_and_cross_page_drift() {
    let dir = TempTestDir::new("admin-ph-pin");
    let mut db = open_chacha_db(&dir, "ph-pin.db", 61);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xE1);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = vec![PrincipalPolicySignerKey {
        user_id: ALICE.to_owned(),
        signing_key_fingerprint: alice.dsa_fp.clone(),
        signing_public_key: alice.dsa_pk.clone(),
    }];

    // 1. Server returns signed g3 when caller pinned g1 -> HashMismatch, no DB writes.
    let wrong_head_page = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [chain_entry(&g1), chain_entry(&g2)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": serde_json::Value::Null },
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &wrong_head_page)]);
    let mut client = admin_client(&mut http, &clock);
    let err = fetch_and_verify_principal_policy_history(
        &mut db,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: Some(&g1.head.state_hash),
            signers: &signers,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms: 1_765_000_000_000,
            stage_id: Some("stg-pin"),
        },
    )
    .unwrap_err();
    assert!(matches!(
        err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert_eq!(count_rows(&mut db, "principal_history_prefixes"), 0);

    // 2. Unpinned discovery locks page 1's currentState (g2); page 2 drifts to g3 -> HashMismatch.
    let page1 = json!({
        "currentState": wire_state(&g2),
        "currentProjection": g2.request_json["projection"],
        "currentGrants": g2.request_json["grants"],
        "previousStates": [chain_entry(&g1)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": 1 },
    });
    let page2_drifted = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [chain_entry(&g2)],
        "historyPage": { "afterVersion": 1, "nextAfterVersion": serde_json::Value::Null },
    });
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &page1), json_resp(200, &page2_drifted)]);
    let mut client2 = admin_client(&mut http2, &clock);
    let drift_err = fetch_and_verify_principal_policy_history(
        &mut db,
        &mut client2,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: None,
            signers: &signers,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms: 1_765_000_000_000,
            stage_id: None,
        },
    )
    .unwrap_err();
    assert!(matches!(
        drift_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 0);
}

#[test]
fn policy_history_finalize_rolls_back_atomically_on_checkpoint_failure_and_rejects_partial_override()
 {
    let dir = TempTestDir::new("admin-ph-atomic");
    let mut db = open_chacha_db(&dir, "ph-atomic.db", 62);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xE2);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = vec![PrincipalPolicySignerKey {
        user_id: ALICE.to_owned(),
        signing_key_fingerprint: alice.dsa_fp.clone(),
        signing_public_key: alice.dsa_pk.clone(),
    }];
    let full_page = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [chain_entry(&g1), chain_entry(&g2)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": serde_json::Value::Null },
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &full_page)]);
    let mut client = admin_client(&mut http, &clock);

    // Inject conflicting v3 checkpoint just before advance_principal_policy_checkpoint runs.
    let mut guarded = ConflictingCheckpointStorage {
        inner: &mut db,
        conflicting_hash: "f".repeat(64),
        injected: false,
    };
    let err = fetch_and_verify_principal_policy_history(
        &mut guarded,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash: Some(&g3.head.state_hash),
            signers: &signers,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms: 1_765_000_000_000,
            stage_id: Some("stg-atomic"),
        },
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::Repo(_)));
    assert!(guarded.injected);

    // Entire finalize savepoint rolled back: zero entries, nodes, stages, or prefixes persisted.
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 0);
    assert_eq!(count_rows(&mut db, "principal_history_nodes"), 0);
    assert_eq!(count_rows(&mut db, "principal_history_stages"), 0);
    assert_eq!(count_rows(&mut db, "principal_history_prefixes"), 0);
    let cp = get_principal_policy_checkpoint(&mut db, "group", GROUP_ID)
        .unwrap()
        .unwrap();
    assert!(matches!(cp.pin, PrincipalPolicyPin::OwnerOnly));

    // Partial root/tree-size override must be rejected rather than silently ignored.
    assert!(matches!(
        load_verified_principal_history_entry(&mut db, &g1.head, Some(&"a".repeat(64)), None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        load_verified_principal_history_entry(&mut db, &g1.head, None, Some(3)),
        Err(SyncError::Protocol(_))
    ));
}

fn build_org_and_groups_fixture(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> (
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
) {
    let (g1, _, _) = build_three_version_group_chain(rng, alice, bob);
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
            group_heads: &[g1.head.clone(), mem1.head.clone()],
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(1),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    (g1, mem1, org1)
}

fn swapped_org_ciphertext(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    first: crate::admin::policy_types::PrincipalHeadRef,
    second: crate::admin::policy_types::PrincipalHeadRef,
) -> String {
    let swapped = build_initial_organization_policy(
        rng,
        &alice.signer(),
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: GROUP_ID,
            member_group_id: MEMBER_GRP,
            group_heads: &[first, second],
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(1),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    format!(
        "{} ",
        swapped.request_json["encryptedPayload"]["ciphertext"]
            .as_str()
            .unwrap()
    )
}

#[test]
fn org_policy_history_payload_verification_rejects_tampered_ciphertext_and_window_violations() {
    let dir = TempTestDir::new("admin-ph-org-tamper");
    let mut db = open_chacha_db(&dir, "ph-org-tamper.db", 63);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xE3);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, mem1, org1) = build_org_and_groups_fixture(&mut rng, &alice, &bob);
    let signers = [PrincipalPolicySignerKey {
        user_id: ALICE.to_owned(),
        signing_key_fingerprint: alice.dsa_fp.clone(),
        signing_public_key: alice.dsa_pk.clone(),
    }];
    let org_history_page = json!({
        "currentState": wire_state(&org1),
        "currentProjection": org1.request_json["projection"],
        "currentGrants": org1.request_json["grants"],
        "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": serde_json::Value::Null },
    });
    let org_evidence_resp = json!({
        "organizationId": ORG_ID,
        "stateHash": org1.head.state_hash,
        "beforeVersion": 2,
        "nextBeforeVersion": serde_json::Value::Null,
        "evidence": {
            "organization": { "head": org1.head.to_json(), "grant": "grant-org" },
            "organizationPayloads": [{
                "reference": org1.head.to_json(),
                "payload": { "ciphertext": org1.request_json["encryptedPayload"]["ciphertext"] },
            }],
            "groups": [{ "head": g1.head.to_json(), "grant": "grant-grp" }],
        },
    });
    let mut bad_window_resp = org_evidence_resp.clone();
    bad_window_resp["evidence"]["organizationPayloads"][0]["reference"]["version"] = json!(2);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &org_history_page),
        json_resp(200, &org_evidence_resp),
        json_resp(200, &bad_window_resp),
    ]);
    let mut client = admin_client(&mut http, &clock);

    // 1. Persist Merkle-verified org history, then verify authentic payload against signed state.
    let _ = fetch_and_verify_principal_policy_history(
        &mut db,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "organization",
            principal_id: ORG_ID,
            pinned_state_hash: Some(&org1.head.state_hash),
            signers: &signers,
            external_authority: None,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms: 1_765_000_000_000,
            stage_id: None,
        },
    )
    .unwrap();
    let page = fetch_organization_policy_history_page(
        &mut db,
        &mut client,
        ORG_ID,
        &org1.head.state_hash,
        Some(2),
    )
    .unwrap();
    let verified =
        verify_organization_directory_payload(&mut db, &page.organization_payloads[0], None, None)
            .unwrap();
    assert_eq!(verified.descriptor.group_heads.len(), 2);

    // 2. Server-substituted descriptor ciphertext fails cryptographic binding with HashMismatch.
    let mut tampered = page.organization_payloads[0].clone();
    tampered.ciphertext = swapped_org_ciphertext(&mut rng, &alice, mem1.head, g1.head);
    let tamper_err =
        verify_organization_directory_payload(&mut db, &tampered, None, None).unwrap_err();
    assert!(matches!(
        tamper_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));

    // 3. Payload reference version >= beforeVersion is refused.
    let err = fetch_organization_policy_history_page(
        &mut db,
        &mut client,
        ORG_ID,
        &org1.head.state_hash,
        Some(2),
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));
}
