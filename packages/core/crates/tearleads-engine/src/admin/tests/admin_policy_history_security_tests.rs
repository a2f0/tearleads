#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::admin_policy_history_tests::{
    ALICE, AdminHistoryFixture, BOB, GROUP_ID, HistoryFetchTarget, MEMBER_GRP, NOW_CLOCK_MS,
    NOW_EPOCH_MS, ORG_ID, SIGNED_AT, chain_entry, fetch_principal_history,
    fetch_principal_history_scripted, history_page_json,
};
use super::admin_policy_tests::{
    InitialOrgIds, TestIdentityKeys, founder_initial_group_policy, founder_initial_org_policy,
    plain_group_update_ctx, snapshot_from_output,
};
use super::{count_table_rows, test_admin_client};
use crate::admin::policy_history::{
    VerifiedPolicyAuthority, VerifiedPrincipalHistorySummary, load_verified_principal_history_entry,
};
use crate::admin::policy_history_org::{
    fetch_organization_policy_history_page, verify_organization_directory_payload,
};
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput, RemoveGroupMemberInput,
    build_add_group_member_policy, build_initial_group_policy, build_remove_group_member_policy,
};
use crate::admin::policy_types::{
    PrincipalHeadRef, PrincipalProjectionEntry, SignedPrincipalPolicyOutput,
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

#[test]
fn policy_history_rejects_pinned_head_mismatch_and_cross_page_drift() {
    let mut fx = AdminHistoryFixture::new("admin-ph-pin", "ph-pin.db", 61, 0xE1);

    // 1. Server returns signed g3 when caller pinned g1 -> HashMismatch, no DB writes.
    let wrong_head_page =
        history_page_json(&fx.g3, &[chain_entry(&fx.g1), chain_entry(&fx.g2)], 0, None);
    let pinned_target =
        HistoryFetchTarget::group(&fx.signers, Some(&fx.g1.head.state_hash), NOW_EPOCH_MS)
            .with_stage_id("stg-pin");
    let err = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(200, &wrong_head_page)],
        &pinned_target,
    )
    .0
    .unwrap_err();
    assert!(matches!(
        err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert_eq!(
        count_table_rows(&mut fx.db, "principal_history_prefixes"),
        0
    );

    // 2. Unpinned discovery locks page 1's currentState (g2); page 2 drifts to g3 -> HashMismatch.
    let page1 = history_page_json(&fx.g2, &[chain_entry(&fx.g1)], 0, Some(1));
    let page2_drifted = history_page_json(&fx.g3, &[chain_entry(&fx.g2)], 1, None);
    let unpinned_target = HistoryFetchTarget::group(&fx.signers, None, NOW_EPOCH_MS);
    let drift_err = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(200, &page1), json_resp(200, &page2_drifted)],
        &unpinned_target,
    )
    .0
    .unwrap_err();
    assert!(matches!(
        drift_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    assert_eq!(count_table_rows(&mut fx.db, "principal_history_entries"), 0);
}

#[test]
fn policy_history_refuses_a_forged_signature_and_stores_nothing() {
    let mut fx = AdminHistoryFixture::new("admin-ph-forged", "ph-forged.db", 63, 0xE3);
    let mut forged = chain_entry(&fx.g2);
    forged["state"]["signature"] = fx.g1.request_json["state"]["signature"].clone();
    let page = history_page_json(&fx.g3, &[chain_entry(&fx.g1), forged], 0, None);
    let target = HistoryFetchTarget::group(&fx.signers, None, NOW_EPOCH_MS);
    let answers = vec![json_resp(200, &page)];
    let (refused, _) = fetch_principal_history_scripted(&mut fx.db, &fx.clock, answers, &target);
    let refused = refused.unwrap_err();
    assert!(
        matches!(
            &refused,
            SyncError::Keying(r) if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
        ),
        "{refused:?}"
    );
    for table in ["principal_history_entries", "principal_history_prefixes"] {
        assert_eq!(count_table_rows(&mut fx.db, table), 0, "{table}");
    }
}

#[test]
fn policy_history_finalize_rolls_back_atomically_on_checkpoint_failure_and_rejects_partial_override()
 {
    let mut fx = AdminHistoryFixture::new("admin-ph-atomic", "ph-atomic.db", 62, 0xE2);
    let full_page = history_page_json(&fx.g3, &[chain_entry(&fx.g1), chain_entry(&fx.g2)], 0, None);
    let target = HistoryFetchTarget::group(&fx.signers, Some(&fx.g3.head.state_hash), NOW_EPOCH_MS)
        .with_stage_id("stg-atomic");

    // Inject conflicting v3 checkpoint just before advance_principal_policy_checkpoint runs.
    let mut guarded = ConflictingCheckpointStorage {
        inner: &mut fx.db,
        conflicting_hash: "f".repeat(64),
        injected: false,
    };
    let err = fetch_principal_history_scripted(
        &mut guarded,
        &fx.clock,
        vec![json_resp(200, &full_page)],
        &target,
    )
    .0
    .unwrap_err();
    assert!(matches!(err, SyncError::Repo(_)));
    assert!(guarded.injected);

    // Entire finalize savepoint rolled back: zero entries, nodes, stages, or prefixes persisted.
    assert_eq!(count_table_rows(&mut fx.db, "principal_history_entries"), 0);
    assert_eq!(count_table_rows(&mut fx.db, "principal_history_nodes"), 0);
    assert_eq!(count_table_rows(&mut fx.db, "principal_history_stages"), 0);
    assert_eq!(
        count_table_rows(&mut fx.db, "principal_history_prefixes"),
        0
    );
    let cp = get_principal_policy_checkpoint(&mut fx.db, "group", GROUP_ID)
        .unwrap()
        .unwrap();
    assert!(matches!(cp.pin, PrincipalPolicyPin::OwnerOnly));

    // Partial root/tree-size override must be rejected rather than silently ignored.
    assert!(matches!(
        load_verified_principal_history_entry(&mut fx.db, &fx.g1.head, Some(&"a".repeat(64)), None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        load_verified_principal_history_entry(&mut fx.db, &fx.g1.head, None, Some(3)),
        Err(SyncError::Protocol(_))
    ));
}

fn swapped_org_ciphertext(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    first: PrincipalHeadRef,
    second: PrincipalHeadRef,
) -> String {
    let swapped = founder_initial_org_policy(
        rng,
        alice,
        InitialOrgIds {
            organization: ORG_ID,
            admin_group: GROUP_ID,
            member_group: MEMBER_GRP,
        },
        &[first, second],
        SIGNED_AT,
    );
    format!(
        "{} ",
        swapped.request_json["encryptedPayload"]["ciphertext"]
            .as_str()
            .unwrap()
    )
}

#[test]
fn org_policy_history_payload_verification_rejects_tampered_ciphertext_and_window_violations() {
    let mut fx = AdminHistoryFixture::new("admin-ph-org-tamper", "ph-org-tamper.db", 63, 0xE3);
    let mem1 =
        founder_initial_group_policy(&mut fx.rng, &fx.alice, MEMBER_GRP, "ct-mem", SIGNED_AT);
    let org1 = founder_initial_org_policy(
        &mut fx.rng,
        &fx.alice,
        InitialOrgIds {
            organization: ORG_ID,
            admin_group: GROUP_ID,
            member_group: MEMBER_GRP,
        },
        &[fx.g1.head.clone(), mem1.head.clone()],
        SIGNED_AT,
    );
    let org_history_page = history_page_json(&org1, &[], 0, None);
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
            "groups": [{ "head": fx.g1.head.to_json(), "grant": "grant-grp" }],
        },
    });
    let mut bad_window_resp = org_evidence_resp.clone();
    bad_window_resp["evidence"]["organizationPayloads"][0]["reference"]["version"] = json!(2);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &org_history_page),
        json_resp(200, &org_evidence_resp),
        json_resp(200, &bad_window_resp),
    ]);
    let mut client = test_admin_client(&mut http, &fx.clock, ALICE, "tok-hist");

    // 1. Persist Merkle-verified org history, then verify authentic payload against signed state.
    let org_target =
        HistoryFetchTarget::org(&fx.signers, Some(&org1.head.state_hash), NOW_EPOCH_MS);
    let _ = fetch_principal_history(&mut fx.db, &mut client, &org_target).unwrap();
    let page = fetch_organization_policy_history_page(
        &mut fx.db,
        &mut client,
        ORG_ID,
        &org1.head.state_hash,
        Some(2),
    )
    .unwrap();
    let verified = verify_organization_directory_payload(
        &mut fx.db,
        &page.organization_payloads[0],
        None,
        None,
    )
    .unwrap();
    assert_eq!(verified.descriptor.group_heads.len(), 2);

    // 2. Server-substituted descriptor ciphertext fails cryptographic binding with HashMismatch.
    let mut tampered = page.organization_payloads[0].clone();
    tampered.ciphertext = swapped_org_ciphertext(&mut fx.rng, &fx.alice, mem1.head, fx.g1.head);
    let tamper_err =
        verify_organization_directory_payload(&mut fx.db, &tampered, None, None).unwrap_err();
    assert!(matches!(
        tamper_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));

    // 3. Payload reference version >= beforeVersion is refused.
    let err = fetch_organization_policy_history_page(
        &mut fx.db,
        &mut client,
        ORG_ID,
        &org1.head.state_hash,
        Some(2),
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));
}

struct AuthorityRollbackFixture {
    admins_v1: SignedPrincipalPolicyOutput,
    admins_v2: SignedPrincipalPolicyOutput,
    mem_v1: SignedPrincipalPolicyOutput,
    mem_v2: SignedPrincipalPolicyOutput,
    mem_v3: SignedPrincipalPolicyOutput,
    signers: Vec<PrincipalPolicySignerKey>,
}

fn build_admins_two_version_chain(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> (SignedPrincipalPolicyOutput, SignedPrincipalPolicyOutput) {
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
            context: plain_group_update_ctx(&v1_snap, SIGNED_AT),
            removed_user_id: BOB,
            remaining_member_targets: &[alice.target(1)],
        },
    )
    .unwrap();
    (v1, v2)
}

fn add_member_under_external_authority(
    rng: &mut TestRng,
    signer: &TestIdentityKeys,
    prev: &SignedPrincipalPolicyOutput,
    prev_projection: Vec<PrincipalProjectionEntry>,
    current_members: &[&TestIdentityKeys],
    added: &TestIdentityKeys,
    authority: &PrincipalHeadRef,
) -> SignedPrincipalPolicyOutput {
    let snap = snapshot_from_output(prev, prev_projection, vec![]);
    let current_targets: Vec<_> = current_members.iter().map(|m| m.target(1)).collect();
    build_add_group_member_policy(
        rng,
        &signer.signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &snap,
                external_authority: Some(authority),
                signed_at: SIGNED_AT,
                container_mutations: None,
            },
            target_member: &added.projection("member"),
            target_encryption: &added.target(1),
            current_member_targets: &current_targets,
            signer_encryption_secret_key: None,
        },
    )
    .unwrap()
}

fn build_authority_rollback_fixture() -> AuthorityRollbackFixture {
    let mut rng = TestRng(0xE4);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let carol = TestIdentityKeys::generate(&mut rng, "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    let dave = TestIdentityKeys::generate(&mut rng, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    let eve = TestIdentityKeys::generate(&mut rng, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    let (admins_v1, admins_v2) = build_admins_two_version_chain(&mut rng, &alice, &bob);
    let mem_v1 = founder_initial_group_policy(&mut rng, &carol, MEMBER_GRP, "ct-mem-v1", SIGNED_AT);
    let mem_v2 = add_member_under_external_authority(
        &mut rng,
        &alice,
        &mem_v1,
        vec![carol.projection("admin")],
        &[&carol],
        &dave,
        &admins_v2.head,
    );
    let mem_v3 = add_member_under_external_authority(
        &mut rng,
        &bob,
        &mem_v2,
        vec![carol.projection("admin"), dave.projection("member")],
        &[&carol, &dave],
        &eve,
        &admins_v1.head,
    );
    let signers = [&alice, &bob, &carol]
        .into_iter()
        .map(TestIdentityKeys::signer_key)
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
    let page1 = history_page_json(
        &fix.mem_v3,
        &[chain_entry(&fix.mem_v1), mem_v2_entry],
        0,
        Some(2),
    );
    let page2 = history_page_json(&fix.mem_v3, &[], 2, None);
    let target = HistoryFetchTarget::group(
        &fix.signers,
        Some(&fix.mem_v3.head.state_hash),
        NOW_EPOCH_MS,
    )
    .with_principal("group", MEMBER_GRP)
    .with_external_authority(authority);
    fetch_principal_history_scripted(
        db,
        clock,
        vec![json_resp(200, &page1), json_resp(200, &page2)],
        &target,
    )
    .0
}

#[test]
fn policy_history_refuses_float_version_authority_rollback_across_pages() {
    let dir = TempTestDir::new("admin-ph-ea-rollback");
    let mut db = open_chacha_db(&dir, "ph-ea-rollback.db", 64);
    let clock = FixedClock(NOW_CLOCK_MS);
    let fix = build_authority_rollback_fixture();
    assert!(fix.mem_v2.request_json["state"]["externalAuthority"].is_object());
    assert!(fix.mem_v3.request_json["state"]["externalAuthority"].is_object());

    let admins_page = history_page_json(&fix.admins_v2, &[chain_entry(&fix.admins_v1)], 0, None);
    let admins_target = HistoryFetchTarget::group(
        &fix.signers,
        Some(&fix.admins_v2.head.state_hash),
        NOW_EPOCH_MS,
    );
    let authority = fetch_principal_history_scripted(
        &mut db,
        &clock,
        vec![json_resp(200, &admins_page)],
        &admins_target,
    )
    .0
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
