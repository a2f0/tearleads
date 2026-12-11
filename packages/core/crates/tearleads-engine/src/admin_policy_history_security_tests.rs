#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, fetch_and_verify_principal_policy_history,
    load_verified_principal_history_entry,
};
use crate::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, ORG_ID, SIGNED_AT, admin_client, build_three_version_group_chain,
    chain_entry, wire_state,
};
use crate::admin_policy_tests::TestIdentityKeys;
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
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
    match res.rows[0].columns["cnt"] {
        SqlValue::Integer(n) => n,
        ref other => panic!("expected integer count, got {other:?}"),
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
