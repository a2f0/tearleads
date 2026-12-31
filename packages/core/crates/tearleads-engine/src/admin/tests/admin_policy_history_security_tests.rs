#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, MEMBER_GRP, ORG_ID, SIGNED_AT, admin_client,
    build_three_version_group_chain, chain_entry, wire_state,
};
use super::admin_policy_tests::{TestIdentityKeys, snapshot_from_output};
use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, VerifiedPolicyAuthority, VerifiedPrincipalHistorySummary,
    fetch_and_verify_principal_policy_history, load_verified_principal_history_entry,
};
use crate::admin::policy_history_org::{
    fetch_organization_policy_history_page, verify_organization_directory_payload,
};
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    RemoveGroupMemberInput, build_add_group_member_policy, build_initial_group_policy,
    build_initial_organization_policy, build_remove_group_member_policy,
};
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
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

fn page_json(
    head: &SignedPrincipalPolicyOutput,
    previous: &[serde_json::Value],
    after_version: u64,
    next_after_version: Option<u64>,
) -> serde_json::Value {
    json!({
        "currentState": wire_state(head),
        "currentProjection": head.request_json["projection"],
        "currentGrants": head.request_json["grants"],
        "previousStates": previous,
        "historyPage": { "afterVersion": after_version, "nextAfterVersion": next_after_version },
    })
}

fn fetch_history(
    db: &mut impl StoragePort,
    client: &mut crate::admin::http::AdminHttpClient<'_, ScriptedHttp, FixedClock>,
    target: (&str, &str),
    pinned_state_hash: Option<&str>,
    signers: &[PrincipalPolicySignerKey],
    external_authority: Option<&VerifiedPolicyAuthority>,
    stage_id: Option<&str>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    fetch_and_verify_principal_policy_history(
        db,
        client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: target.0,
            principal_id: target.1,
            pinned_state_hash,
            signers,
            external_authority,
            expected_references: &[],
            now_iso: SIGNED_AT,
            now_epoch_ms: 1_765_000_000_000,
            stage_id,
        },
    )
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
    let wrong_head_page = page_json(&g3, &[chain_entry(&g1), chain_entry(&g2)], 0, None);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &wrong_head_page)]);
    let mut client = admin_client(&mut http, &clock);
    let err = fetch_history(
        &mut db,
        &mut client,
        ("group", GROUP_ID),
        Some(&g1.head.state_hash),
        &signers,
        None,
        Some("stg-pin"),
    )
    .unwrap_err();
    assert!(matches!(
        err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert_eq!(count_rows(&mut db, "principal_history_prefixes"), 0);

    // 2. Unpinned discovery locks page 1's currentState (g2); page 2 drifts to g3 -> HashMismatch.
    let page1 = page_json(&g2, &[chain_entry(&g1)], 0, Some(1));
    let page2_drifted = page_json(&g3, &[chain_entry(&g2)], 1, None);
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &page1), json_resp(200, &page2_drifted)]);
    let mut client2 = admin_client(&mut http2, &clock);
    let drift_err = fetch_history(
        &mut db,
        &mut client2,
        ("group", GROUP_ID),
        None,
        &signers,
        None,
        None,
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
    let full_page = page_json(&g3, &[chain_entry(&g1), chain_entry(&g2)], 0, None);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &full_page)]);
    let mut client = admin_client(&mut http, &clock);

    // Inject conflicting v3 checkpoint just before advance_principal_policy_checkpoint runs.
    let mut guarded = ConflictingCheckpointStorage {
        inner: &mut db,
        conflicting_hash: "f".repeat(64),
        injected: false,
    };
    let err = fetch_history(
        &mut guarded,
        &mut client,
        ("group", GROUP_ID),
        Some(&g3.head.state_hash),
        &signers,
        None,
        Some("stg-atomic"),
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
    let org_history_page = page_json(&org1, &[], 0, None);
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
    let _ = fetch_history(
        &mut db,
        &mut client,
        ("organization", ORG_ID),
        Some(&org1.head.state_hash),
        &signers,
        None,
        None,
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

struct AuthorityRollbackFixture {
    admins_v1: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    admins_v2: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    mem_v1: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    mem_v2: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    mem_v3: crate::admin::policy_types::SignedPrincipalPolicyOutput,
    signers: Vec<PrincipalPolicySignerKey>,
}

fn build_admins_two_version_chain(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> (
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
    crate::admin::policy_types::SignedPrincipalPolicyOutput,
) {
    let v1 = build_initial_group_policy(
        rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: GROUP_ID,
            payload_ciphertext: "ct-admins-v1",
            initial_projection: &[alice.projection("admin"), bob.projection("admin")],
            initial_member_targets: &[alice.target(1), bob.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let v1_snap = snapshot_from_output(
        &v1,
        vec![alice.projection("admin"), bob.projection("admin")],
        vec![],
    );
    let v2 = build_remove_group_member_policy(
        rng,
        &alice.signer(),
        &RemoveGroupMemberInput {
            admin_group_id: GROUP_ID,
            context: GroupPolicyUpdateContext {
                current: &v1_snap,
                external_authority: None,
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            removed_user_id: BOB,
            remaining_member_targets: &[alice.target(1)],
        },
    )
    .unwrap();
    (v1, v2)
}

fn build_authority_rollback_fixture() -> AuthorityRollbackFixture {
    let mut rng = TestRng(0xE4);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let carol = TestIdentityKeys::generate(&mut rng, "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    let dave = TestIdentityKeys::generate(&mut rng, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    let eve = TestIdentityKeys::generate(&mut rng, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    let (admins_v1, admins_v2) = build_admins_two_version_chain(&mut rng, &alice, &bob);
    let mem_v1 = build_initial_group_policy(
        &mut rng,
        &carol.signer(),
        &InitialGroupPolicyInput {
            group_id: MEMBER_GRP,
            payload_ciphertext: "ct-mem-v1",
            initial_projection: &[carol.projection("admin")],
            initial_member_targets: &[carol.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let mem_v1_snap = snapshot_from_output(&mem_v1, vec![carol.projection("admin")], vec![]);
    let mem_v2 = build_add_group_member_policy(
        &mut rng,
        &alice.signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &mem_v1_snap,
                external_authority: Some(&admins_v2.head),
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            target_member: &dave.projection("member"),
            target_encryption: &dave.target(1),
            current_member_targets: &[carol.target(1)],
            signer_encryption_secret_key: None,
        },
    )
    .unwrap();
    let mem_v2_snap = snapshot_from_output(
        &mem_v2,
        vec![carol.projection("admin"), dave.projection("member")],
        vec![],
    );
    let mem_v3 = build_add_group_member_policy(
        &mut rng,
        &bob.signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &mem_v2_snap,
                external_authority: Some(&admins_v1.head),
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            target_member: &eve.projection("member"),
            target_encryption: &eve.target(1),
            current_member_targets: &[carol.target(1), dave.target(1)],
            signer_encryption_secret_key: None,
        },
    )
    .unwrap();
    let signers = [&alice, &bob, &carol]
        .into_iter()
        .map(|u| PrincipalPolicySignerKey {
            user_id: u.user_id.to_owned(),
            signing_key_fingerprint: u.dsa_fp.clone(),
            signing_public_key: u.dsa_pk.clone(),
        })
        .collect();
    AuthorityRollbackFixture {
        admins_v1,
        admins_v2,
        mem_v1,
        mem_v2,
        mem_v3,
        signers,
    }
}

fn fetch_two_page_member_history(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    fix: &AuthorityRollbackFixture,
    authority: &VerifiedPolicyAuthority,
    use_float_authority_version: bool,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    let mut mem_v2_entry = chain_entry(&fix.mem_v2);
    if use_float_authority_version {
        mem_v2_entry["state"]["externalAuthority"]["version"] = json!(2.0);
    }
    let page1 = page_json(
        &fix.mem_v3,
        &[chain_entry(&fix.mem_v1), mem_v2_entry],
        0,
        Some(2),
    );
    let page2 = page_json(&fix.mem_v3, &[], 2, None);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &page1), json_resp(200, &page2)]);
    let mut client = admin_client(&mut http, clock);
    fetch_history(
        db,
        &mut client,
        ("group", MEMBER_GRP),
        Some(&fix.mem_v3.head.state_hash),
        &fix.signers,
        Some(authority),
        None,
    )
}

#[test]
fn policy_history_refuses_float_version_authority_rollback_across_pages() {
    let dir = TempTestDir::new("admin-ph-ea-rollback");
    let mut db = open_chacha_db(&dir, "ph-ea-rollback.db", 64);
    let clock = FixedClock(1_765_000_000_000);
    let fix = build_authority_rollback_fixture();
    assert!(fix.mem_v2.request_json["state"]["externalAuthority"].is_object());
    assert!(fix.mem_v3.request_json["state"]["externalAuthority"].is_object());

    let admins_page = page_json(&fix.admins_v2, &[chain_entry(&fix.admins_v1)], 0, None);
    let mut http_admins = ScriptedHttp::new(vec![json_resp(200, &admins_page)]);
    let mut client_admins = admin_client(&mut http_admins, &clock);
    let authority = fetch_history(
        &mut db,
        &mut client_admins,
        ("group", GROUP_ID),
        Some(&fix.admins_v2.head.state_hash),
        &fix.signers,
        None,
        None,
    )
    .unwrap()
    .external_authority();

    // 1. Integer version=2 on page 1 + stale Admins v1 on page 2 -> Rollback refusal.
    let int_err =
        fetch_two_page_member_history(&mut db, &clock, &fix, &authority, false).unwrap_err();
    assert!(matches!(
        int_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
    ));

    // 2. Integral-float version=2.0 on page 1 must fail closed rather than clearing latest_authority.
    let float_err =
        fetch_two_page_member_history(&mut db, &clock, &fix, &authority, true).unwrap_err();
    assert!(matches!(
        float_err,
        SyncError::Protocol(_) | SyncError::Keying(_)
    ));
    let cp = get_principal_policy_checkpoint(&mut db, "group", MEMBER_GRP).unwrap();
    assert!(cp.is_none_or(|row| matches!(row.pin, PrincipalPolicyPin::OwnerOnly)));
}
