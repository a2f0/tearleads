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

use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, principal_history_scope_id,
};
use crate::admin::policy_history_resume::parse_history_prefix_progress_v2;
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_mutations_ops::GroupPolicyUpdateContext;
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::admin_policy_history_resume_tests::{NOW_EPOCH_MS, fetch_group_pinned, signer_key};
use crate::admin_policy_history_tests::{
    ALICE, BOB, GROUP_ID, ORG_ID, SIGNED_AT, admin_client, build_three_version_group_chain,
    chain_entry, wire_state,
};
use crate::admin_policy_tests::{TestIdentityKeys, snapshot_from_output};
use crate::auth::register::{
    LEGAL_TERMS_VERSION, RegisterUserInput, RegisterUserOutcome, register_user,
};
use crate::auth_device_enrollment_tests::gen_root_keys;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::run_verified_read;
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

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
        http_rb.seen[0].url.contains("afterVersion=3")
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
