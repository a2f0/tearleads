#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Security and unified-writer persistence tests for incremental policy history
//! resume: rollback/equivocation preservation across 400 cursor fallback and
//! registration v1 history-index + organization-directory persistence.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::principal_history::{
    get_principal_history_prefix, max_cached_organization_directory_version,
    read_organization_policy_directories_range,
};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::admin_policy_history_resume_tests::{
    NOW_EPOCH_MS, count_rows, fetch_group_pinned, signer_key,
};
use super::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, MEMBER_GRP, ORG_ID, SIGNED_AT, admin_client,
    build_three_version_group_chain, chain_entry, wire_state,
};
use super::admin_policy_tests::{TestIdentityKeys, snapshot_from_output};
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, PrincipalHistoryFetchRequest,
    fetch_and_verify_principal_policy_history, principal_history_scope_id,
};
use crate::admin::policy_history_resume::parse_history_prefix_progress_v2;
use crate::admin::policy_mutations_grants::{
    OrgDirectorySuccessorInput, build_organization_directory_successor_policy,
    build_set_group_container_grant_policy,
};
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    build_initial_group_policy, build_initial_organization_policy,
};
use crate::admin::policy_types::{OrganizationAuthorityDescriptor, SignedPrincipalPolicyOutput};
use crate::auth::register::{
    LEGAL_TERMS_VERSION, RegisterUserInput, RegisterUserOutcome, register_user,
};
use crate::auth::tests::auth_device_enrollment_tests::gen_root_keys;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SyncHttpClient;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::verified_read::run_verified_read;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};
use tearleads_core::keying::principal::principal_state_payload_ciphertext_hash;

fn assert_verification_code(err: &SyncError, expected: KeyingVerificationCode, context: &str) {
    assert!(
        matches!(err, SyncError::Keying(r) if r.kind == KeyingRefusalKind::Verification(expected)),
        "{context}: expected {expected:?}, got {err:?}"
    );
}

fn assert_projection_rollback_on_400_fallback(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    signers: &[PrincipalPolicySignerKey],
    g1: &SignedPrincipalPolicyOutput,
    g2: &SignedPrincipalPolicyOutput,
    bad_cursor: HttpResponse,
) {
    let rollback_v2 = json!({
        "currentState": wire_state(g2),
        "currentProjection": g2.request_json["projection"],
        "currentGrants": g2.request_json["grants"],
        "previousStates": [chain_entry(g1)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });
    let mut http_rb = ScriptedHttp::new(vec![bad_cursor, json_resp(200, &rollback_v2)]);
    let mut client_rb = admin_client(&mut http_rb, clock);
    let mut proj_step = PolicyHistoryReadStep::new(PolicyHistoryRead {
        organization_id: ORG_ID.to_owned(),
        principal_type: "group".to_owned(),
        principal_id: GROUP_ID.to_owned(),
        source: PolicyHistorySource::Projection {
            grant: "grant-v2".to_owned(),
        },
        signers: signers.to_vec(),
        external_authority: None,
        expected_references: Vec::new(),
        now_epoch_ms: NOW_EPOCH_MS + 2000,
    });
    let proj_err = run_verified_read(
        &mut proj_step,
        db,
        client_rb.as_sync_client_mut(),
        SIGNED_AT,
    )
    .unwrap_err();
    drop(client_rb);
    assert_eq!(http_rb.seen.len(), 2);
    assert!(
        http_rb.seen[0].url.contains("afterVersion=2")
            && http_rb.seen[1].url.contains("afterVersion=0")
    );
    assert_verification_code(
        &proj_err,
        KeyingVerificationCode::Rollback,
        "400 fallback projection rollback",
    );
}

#[test]
fn rollback_and_equivocation_at_or_below_resumed_prefix_are_still_refused() {
    let dir = TempTestDir::new("admin-hist-400-security");
    let mut db = open_chacha_db(&dir, "sec.db", 73);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xA3);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let signers = [signer_key(ALICE, &alice)];

    let honest_v3 = json!({
        "currentState": wire_state(&g3),
        "currentProjection": g3.request_json["projection"],
        "currentGrants": g3.request_json["grants"],
        "previousStates": [chain_entry(&g1), chain_entry(&g2)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });
    let _ = fetch_group_pinned(
        &mut db,
        &clock,
        vec![json_resp(200, &honest_v3)],
        &g3.head.state_hash,
        &signers,
        NOW_EPOCH_MS,
    )
    .0
    .unwrap();

    // Conflicting forked v3' sharing v1..v2 lineage.
    let s2 = snapshot_from_output(
        &g2,
        vec![alice.projection("admin"), bob.projection("member")],
        Vec::new(),
    );
    let g3_fork = build_set_group_container_grant_policy(
        &mut rng,
        &alice.signer(),
        &GroupPolicyUpdateContext {
            current: &s2,
            external_authority: None,
            signed_at: SIGNED_AT,
            container_mutations: None,
        },
        "ctr-shared",
        "write",
    )
    .unwrap();
    let fork_page = json!({
        "currentState": wire_state(&g3_fork),
        "currentProjection": g3_fork.request_json["projection"],
        "currentGrants": g3_fork.request_json["grants"],
        "previousStates": [chain_entry(&g1), chain_entry(&g2)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    });
    let bad_cursor = json_resp(400, &json!({ "error": "Invalid principal history cursor" }));

    // 1. Equivocation at v3': afterVersion=3 -> 400 -> fallback to afterVersion=0 -> Equivocation.
    let (eq_res, eq_urls) = fetch_group_pinned(
        &mut db,
        &clock,
        vec![bad_cursor.clone(), json_resp(200, &fork_page)],
        &g3_fork.head.state_hash,
        &signers,
        NOW_EPOCH_MS + 1000,
    );
    assert_eq!(eq_urls.len(), 2);
    assert!(eq_urls[0].contains("afterVersion=3") && eq_urls[1].contains("afterVersion=0"));
    assert_verification_code(
        &eq_res.unwrap_err(),
        KeyingVerificationCode::Equivocation,
        "400 fallback equivocation",
    );

    // 2. Projection grant rollback to v2: afterVersion=3 -> 400 -> fallback to 0 -> Rollback.
    assert_projection_rollback_on_400_fallback(&mut db, &clock, &signers, &g1, &g2, bad_cursor);

    // 3. Direct rollback pin to known v2 in verified prefix fails closed with 0 HTTP requests.
    let (direct_res, direct_urls) = fetch_group_pinned(
        &mut db,
        &clock,
        Vec::new(),
        &g2.head.state_hash,
        &signers,
        NOW_EPOCH_MS + 3000,
    );
    assert_eq!(direct_urls, Vec::<String>::new());
    assert_verification_code(
        &direct_res.unwrap_err(),
        KeyingVerificationCode::Rollback,
        "direct rollback pin",
    );
}

struct RegisterEchoHttp;

impl HttpPort for RegisterEchoHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let upd = |node: &Value, key: &str| node[key]["outgoingUpdates"][0]["id"].clone();
        Ok(json_resp(
            201,
            &json!({
                "userId": body["userId"],
                "organizationId": body["organizationId"],
                "rootContainerId": body["rootContainerId"],
                "rootBundleDigest": "cd".repeat(32),
                "rootMetadataDocumentId": body["rootContainerId"],
                "rootMetadataAccessEpoch": 1,
                "rootMetadataAccessStateHash": body["initialRootMetadataDocument"]["expectedManifestHash"],
                "organizationMetadataContainerId": body["initialOrganizationMetadataContainer"]["container"]["event"]["objectId"],
                "committedCoreMetadataUpdateIds": [
                    upd(&body["initialRootMetadataDocument"], "initialSync"),
                    upd(&body["initialOrganizationMetadataContainer"], "initialMetadataSync"),
                ],
                "committedProfileUpdateIds": [
                    upd(&body["initialOrganizationProfileDocument"], "initialSync"),
                    upd(&body["initialRosterProfileDocument"], "initialSync"),
                ],
                "commitLsn": "0/16B3748",
                "commitLsnMode": "tracked",
                "challenge": "ef".repeat(32),
            }),
        ))
    }
}

#[test]
fn register_user_persists_v2_history_prefix_and_organization_directory() {
    let dir = TempTestDir::new("auth-reg-history-index");
    let mut db = open_chacha_db(&dir, "reg-hist.db", 0x67);
    let mut rng = TestRng(47);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let root = gen_root_keys(&mut rng);
    let mut http = RegisterEchoHttp;
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();

    let RegisterUserOutcome::Registered(reg) = register_user(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &RegisterUserInput {
            root_keys: &root,
            accepted_legal_terms_version: LEGAL_TERMS_VERSION,
            user_id: None,
            root_container_id: None,
            device_label: None,
            device_descriptor: None,
            organization_profile_name: None,
            roster_profile_nickname: None,
            system_containers: &[],
            now_iso: "2026-06-01T00:00:00.000Z",
        },
    )
    .unwrap() else {
        panic!("expected Registered");
    };

    let org_scope = principal_history_scope_id("organization", &reg.organization_id);
    let org_prefix = get_principal_history_prefix(&mut db, &org_scope)
        .unwrap()
        .expect("registration must populate principal_history_prefixes");
    assert_eq!(org_prefix.version, 1);
    assert!(
        parse_history_prefix_progress_v2(&org_prefix.progress).is_some(),
        "registration prefix must use format-v2 frontier progress"
    );
    assert_eq!(
        max_cached_organization_directory_version(&mut db, &reg.organization_id).unwrap(),
        Some(1)
    );
    let dirs =
        read_organization_policy_directories_range(&mut db, &reg.organization_id, 1, 1).unwrap();
    assert_eq!(dirs.len(), 1);
    assert_eq!(dirs[0].version, 1);
}

pub(crate) fn wire_org_bundle(
    out: &SignedPrincipalPolicyOutput,
    previous: &[Value],
    after_version: u64,
    next_after_version: Option<u64>,
) -> Value {
    json!({
        "currentState": wire_state(out),
        "currentProjection": out.request_json["projection"],
        "currentGrants": out.request_json["grants"],
        "currentPayload": {
            "principalType": "organization",
            "principalId": ORG_ID,
            "stateHash": out.head.state_hash,
            "ciphertext": out.request_json["encryptedPayload"]["ciphertext"],
        },
        "currentMemberEnvelopes": {
            "principalType": "organization",
            "principalId": ORG_ID,
            "epoch": out.head.key_epoch,
            "stateHash": out.head.state_hash,
            "envelopes": out.request_json["memberEnvelopes"],
        },
        "previousStates": previous,
        "historyPage": {
            "afterVersion": after_version,
            "nextAfterVersion": next_after_version,
        },
    })
}

pub(crate) fn build_three_version_org_chain_for(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    g1: &SignedPrincipalPolicyOutput,
    g2: &SignedPrincipalPolicyOutput,
    g3: &SignedPrincipalPolicyOutput,
) -> (
    SignedPrincipalPolicyOutput,
    SignedPrincipalPolicyOutput,
    SignedPrincipalPolicyOutput,
) {
    let m1 = build_initial_group_policy(
        rng,
        &alice.signer(),
        &InitialGroupPolicyInput {
            group_id: MEMBER_GRP,
            payload_ciphertext: "ct-members",
            initial_projection: &[alice.projection("admin")],
            initial_member_targets: &[alice.target(1)],
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let desc = |g: &SignedPrincipalPolicyOutput| OrganizationAuthorityDescriptor {
        organization_id: ORG_ID.to_owned(),
        admin_group_id: GROUP_ID.to_owned(),
        member_group_id: MEMBER_GRP.to_owned(),
        group_heads: vec![g.head.clone(), m1.head.clone()],
    };
    let o1 = build_initial_organization_policy(
        rng,
        &alice.signer(),
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: GROUP_ID,
            member_group_id: MEMBER_GRP,
            group_heads: &[g1.head.clone(), m1.head.clone()],
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(1),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let snap1 = snapshot_from_output(&o1, vec![alice.projection("admin")], Vec::new());
    let o2 = build_organization_directory_successor_policy(
        rng,
        &alice.signer(),
        &OrgDirectorySuccessorInput {
            current: &snap1,
            next_descriptor: &desc(g2),
            admin_projection: &[alice.projection("admin")],
            admin_targets: &[alice.target(1)],
            signer_encryption_secret_key: Some(&alice.kem_sk),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    let snap2 = snapshot_from_output(&o2, vec![alice.projection("admin")], Vec::new());
    let o3 = build_organization_directory_successor_policy(
        rng,
        &alice.signer(),
        &OrgDirectorySuccessorInput {
            current: &snap2,
            next_descriptor: &desc(g3),
            admin_projection: &[alice.projection("admin")],
            admin_targets: &[alice.target(1)],
            signer_encryption_secret_key: Some(&alice.kem_sk),
            signed_at: SIGNED_AT,
        },
    )
    .unwrap();
    (o1, o2, o3)
}

pub(crate) fn fetch_org_unpinned(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    responses: Vec<HttpResponse>,
    signers: &[PrincipalPolicySignerKey],
    now_epoch_ms: i64,
) -> (
    Result<crate::admin::policy_history::VerifiedPrincipalHistorySummary, SyncError>,
    usize,
) {
    let mut http = ScriptedHttp::new(responses);
    let mut client = admin_client(&mut http, clock);
    let res = fetch_and_verify_principal_policy_history(
        db,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type: "organization",
            principal_id: ORG_ID,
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
    (res, http.seen.len())
}

#[test]
fn unpinned_multipage_unchanged_head_refuses_forged_current_state_and_prunes_bundles() {
    let dir = TempTestDir::new("admin-hist-unpinned-multipage-sec");
    let mut db = open_chacha_db(&dir, "unpinned.db", 75);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(0xA7);
    let alice = TestIdentityKeys::generate(&mut rng, ALICE);
    let bob = TestIdentityKeys::generate(&mut rng, BOB);
    let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
    let (o1, o2, o3) = build_three_version_org_chain_for(&mut rng, &alice, &g1, &g2, &g3);
    let signers = [signer_key(ALICE, &alice)];

    // 1. Advance org history v1 -> v2 -> v3 and confirm superseded bundles are pruned.
    for (idx, body) in [
        wire_org_bundle(&o1, &[], 0, None),
        wire_org_bundle(&o2, &[chain_entry(&o1)], 0, None),
        wire_org_bundle(&o3, &[chain_entry(&o1), chain_entry(&o2)], 0, None),
    ]
    .into_iter()
    .enumerate()
    {
        let ts = NOW_EPOCH_MS + i64::try_from(idx).unwrap() * 1000;
        let _ = fetch_org_unpinned(&mut db, &clock, vec![json_resp(200, &body)], &signers, ts)
            .0
            .unwrap();
    }
    assert_eq!(count_rows(&mut db, "principal_policy_bundles"), 1);
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 3);
    let honest_v3_ct = o3.request_json["encryptedPayload"]["ciphertext"]
        .as_str()
        .unwrap()
        .to_owned();

    // 2. Malicious unpinned multi-page response replays real version=3 & stateHash
    //    with forged payloadCiphertextHash, currentPayload, and currentProjection.
    let forged_ct = r#"{"version":2,"organizationId":"11111111-1111-4111-8111-111111111111","adminGroupId":"99999999-9999-4999-8999-999999999999","memberGroupId":"33333333-3333-4333-8333-333333333333","groupHeads":[]}"#;
    let forged_hash = hex_lower(&principal_state_payload_ciphertext_hash(forged_ct));
    let mut forged_p1 = wire_org_bundle(&o3, &[chain_entry(&o1), chain_entry(&o2)], 0, Some(2));
    forged_p1["currentState"]["payloadCiphertextHash"] = Value::String(forged_hash);
    forged_p1["currentPayload"]["ciphertext"] = Value::String(forged_ct.to_owned());
    forged_p1["currentProjection"] = json!([]);
    let mut forged_p2 = forged_p1.clone();
    forged_p2["previousStates"] = json!([]);
    forged_p2["historyPage"] = json!({ "afterVersion": 2, "nextAfterVersion": Value::Null });

    let (bad_res, _) = fetch_org_unpinned(
        &mut db,
        &clock,
        vec![json_resp(200, &forged_p1), json_resp(200, &forged_p2)],
        &signers,
        NOW_EPOCH_MS + 5000,
    );
    assert_verification_code(
        &bad_res.unwrap_err(),
        KeyingVerificationCode::HashMismatch,
        "forged unpinned multipage unchanged currentState",
    );
    let dirs = read_organization_policy_directories_range(&mut db, ORG_ID, 3, 3).unwrap();
    assert_eq!(dirs.len(), 1);
    assert_eq!(dirs[0].ciphertext, honest_v3_ct);

    // 3. Honest unpinned multi-page unchanged-head response finishes in 1 request.
    let honest_p1 = wire_org_bundle(&o3, &[chain_entry(&o1), chain_entry(&o2)], 0, Some(2));
    let (ok_res, reqs) = fetch_org_unpinned(
        &mut db,
        &clock,
        vec![json_resp(200, &honest_p1)],
        &signers,
        NOW_EPOCH_MS + 6000,
    );
    let ok_sum = ok_res.unwrap();
    assert_eq!((reqs, ok_sum.pages_fetched, ok_sum.tree_size), (1, 1, 3));
}
