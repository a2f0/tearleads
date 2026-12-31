//! Tests for unpinned-signer policy warming vs pinned-signer missing-key
//! security incidents, trust-epoch wakeups, and Admins/Group propagation (#3424).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_engine::admin::policy_history_page_step::{
    PolicyHistoryPageRead, PolicyHistoryPageReadStep, PolicyHistoryRead, PolicyHistorySource,
};
use tearleads_engine::admin::policy_mutations::{
    InitialOrgPolicyInput, PrincipalSigner, build_initial_organization_policy,
};
use tearleads_engine::admin::policy_types::{
    MemberEncryptionTarget, PrincipalHeadRef, PrincipalProjectionEntry, SignedPrincipalPolicyOutput,
};
use tearleads_engine::auth::register_policies::BuiltPrincipalPolicy;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};

use super::race_tests::{
    IdentityFixture, founding_org, page_json_from_request, principal_policy_page_json,
    runtime_for_bob, seed_read_model_head,
};
use super::*;
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::org::commands_organization_check::{OrganizationCheck, OrganizationCheckRun};
use crate::proto_system::migrate_schema_core;
use crate::remote::remote_tape::{RecordedHttpStep, http_request_digest};
use crate::session_state::WasmEngineState;
use crate::sync::sync_effects::StepHttpPort;
use crate::test_host::NativeCallbackHost;

const ORIGIN: &str = "https://api.tearleads.test";
const NOW: &str = "2026-04-01T00:00:00.000Z";
const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const ADMINS_ID: &str = "33333333-3333-4333-8333-333333333333";
const MEMBERS_ID: &str = "44444444-4444-4444-8444-444444444444";

fn signed_org_policy_page_json(p: &SignedPrincipalPolicyOutput) -> Value {
    page_json_from_request(
        "organization",
        &p.head.principal_id,
        &p.head.state_hash,
        &p.request_json,
    )
}

/// Drives `run_org_policy_warm` until it finishes, serving `org` on `/policy`
/// and `404` on any `/auth/device-states/` lookup.
fn run_warm_until_settled(
    host: &NativeCallbackHost,
    rt: &WasmSyncRuntime,
    org: &BuiltPrincipalPolicy,
) -> CheckReport {
    let run = OrganizationCheckRun::for_test(
        OrganizationCheck::OrgPolicyWarm { pass: 1 },
        org.principal_id.clone(),
        rt.session_user_id(),
        10_000,
        "2026-04-01T00:00:00.000Z".to_owned(),
        rt.trust_epoch(),
    );
    let clock = FixedClock(10_000);
    let mut storage = HostStoragePort::new(host);
    let mut answers = Vec::new();
    for _ in 0..8 {
        let mut http = StepHttpPort::answered(answers);
        let client = rt.build_step_sync_client(&mut http, &clock).unwrap();
        let report = rt.run_org_policy_warm(&mut storage, client, &run).unwrap();
        let (mut returned_answers, wanted) = http.into_answers();
        let Some(req) = wanted else {
            return report;
        };
        let resp = if req.url.contains("/principals/organization/") {
            HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: principal_policy_page_json(org).to_string().into_bytes(),
            }
        } else {
            HttpResponse {
                status: 404,
                headers: Vec::new(),
                body: br#"{"error":"not_found"}"#.to_vec(),
            }
        };
        returned_answers.push(RecordedHttpStep {
            request_digest: http_request_digest(&req),
            mutating: false,
            response: Ok(resp),
            answered_at_ms: 10_000,
        });
        answers = returned_answers;
    }
    panic!("run_warm_until_settled did not settle within 8 steps");
}

#[test]
fn unpinned_signer_records_no_incident_and_wakes_on_trust_commit() {
    let host = open_migrated_host();
    let alice = IdentityFixture::generate(11, "22222222-2222-4222-8222-222222222222");
    let bob = IdentityFixture::generate(61, "99999999-9999-4999-8999-999999999999");
    let (_, _, org) = founding_org(&alice, ORG_ID, ADMINS_ID, MEMBERS_ID);
    seed_read_model_head(&host, ORG_ID, &org.state_hash, MEMBERS_ID);

    // Bob has NO identity pin for Alice -> unpinned signer must NOT record an incident.
    let mut rt = runtime_for_bob(ORG_ID, &bob);
    let report = run_warm_until_settled(&host, &rt, &org);
    assert!(report.refusals.is_empty(), "{:?}", report.refusals);
    let epoch = rt.trust_epoch();
    let expected = PolicyWarmOutcome::Unpinned {
        org_state_hash: org.state_hash.clone(),
        trust_epoch: epoch,
    };
    assert_eq!(report.warm, Some(expected.clone()));

    // Settling Unpinned holds off retries at the same trust epoch, then wakes once
    // a background lane calls executor.note_trust_commit() (bypassing rt.note_trust_commit()).
    rt.checks.org_policy_warm.want(ORG_ID);
    let pass = rt.checks.org_policy_warm.start();
    assert!(
        rt.checks
            .org_policy_warm
            .finish(ORG_ID, pass, &expected, 10_000)
    );
    assert_eq!(rt.org_policy_warm_wakeup_ms(), None);
    assert!(
        rt.checks
            .org_policy_warm
            .is_settled(ORG_ID, &org.state_hash, epoch)
    );
    rt.executor.as_mut().unwrap().note_trust_commit();
    assert_eq!(rt.org_policy_warm_wakeup_ms(), Some(0));
    let mut effects = Vec::new();
    rt.start_due_org_policy_warm(&host, 10_000, &mut effects);
    assert!(
        effects.iter().any(|fx| matches!(
            fx,
            tearleads_client::execution::HostEffect::SendHttp { request, .. }
                if request.url.contains("/principals/organization/")
        )),
        "start_due_org_policy_warm must re-arm and start after executor.note_trust_commit()"
    );
}

#[test]
fn pinned_signer_with_mismatched_key_still_records_security_incident() {
    let host = open_migrated_host();
    let signer_alice = IdentityFixture::generate(21, "22222222-2222-4222-8222-222222222223");
    let pinned_other_alice = IdentityFixture::generate(55, "22222222-2222-4222-8222-222222222223");
    let bob = IdentityFixture::generate(62, "99999999-9999-4999-8999-999999999998");
    let (_, _, org) = founding_org(&signer_alice, ORG_ID, ADMINS_ID, MEMBERS_ID);
    seed_read_model_head(&host, ORG_ID, &org.state_hash, MEMBERS_ID);

    // Pin Alice with a DIFFERENT root signing key -> missing key is NOT an unpinned signer.
    let mut storage = HostStoragePort::new(&host);
    let _ = upsert_trusted_user_identity_pin(&mut storage, &pinned_other_alice.pin()).unwrap();

    let report = run_warm_until_settled(&host, &runtime_for_bob(ORG_ID, &bob), &org);
    assert!(
        report.refusals.iter().any(|(_, err)| matches!(
            err,
            SyncError::Keying(k)
                if k.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
        )),
        "expected MissingDependency refusal: {:?}",
        report.refusals
    );
}

fn principal_head_ref(p: &BuiltPrincipalPolicy) -> PrincipalHeadRef {
    PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: p.principal_id.clone(),
        version: 1,
        state_hash: p.state_hash.clone(),
        key_epoch: 1,
        key_fingerprint: p.key_fingerprint.clone(),
    }
}

fn build_org_referencing_groups(
    host: &NativeCallbackHost,
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    alice: &IdentityFixture,
    admins: &BuiltPrincipalPolicy,
    members: &BuiltPrincipalPolicy,
) -> SignedPrincipalPolicyOutput {
    let dev_hash = "d".repeat(64);
    let _ = advance_user_device_chain_checkpoint(
        storage,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: alice.user_id.clone(),
            root_signing_key_fingerprint: alice.sign_fp.clone(),
            root_recovery_key_fingerprint: alice.rec_fp.clone(),
            version: 1,
            state_hash: dev_hash.clone(),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();
    let heads = [principal_head_ref(admins), principal_head_ref(members)];
    let proj = PrincipalProjectionEntry {
        user_id: alice.user_id.clone(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: user_identity_bundle_fingerprint(
            ORIGIN,
            &alice.user_id,
            &alice.sign_pk,
            &alice.rec_pk,
        ),
    };
    let target = MemberEncryptionTarget {
        user_id: alice.user_id.clone(),
        user_device_state_hash: dev_hash,
        user_key_epoch: 1,
        public_key: alice.rec_pk.clone(),
    };
    build_initial_organization_policy(
        &mut HostRng::new(host),
        &PrincipalSigner {
            user_id: &alice.user_id,
            device_id: "root",
            signing_public_key: &alice.sign_pk,
            signing_secret_key: &alice.sign_sk,
            checkpoints: RecipientCheckpoints::load_with_identities(storage).unwrap(),
        },
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: &admins.principal_id,
            member_group_id: &members.principal_id,
            group_heads: &heads,
            founder_projection: &proj,
            founder_target: &target,
            signed_at: NOW,
        },
    )
    .unwrap()
}

fn open_migrated_host() -> NativeCallbackHost {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::default();
    migrate_schema_core(&host, &mut state).unwrap();
    host
}

#[test]
fn unpinned_signers_only_propagates_through_admins_phase() {
    let host = open_migrated_host();
    let alice = IdentityFixture::generate(31, "22222222-2222-4222-8222-222222222224");
    let carol = IdentityFixture::generate(41, "22222222-2222-4222-8222-222222222225");
    let (carol_admins, carol_members, _) = founding_org(&carol, ORG_ID, ADMINS_ID, MEMBERS_ID);

    let mut storage = HostStoragePort::new(&host);
    let _ = upsert_trusted_user_identity_pin(&mut storage, &alice.pin()).unwrap();
    let org =
        build_org_referencing_groups(&host, &mut storage, &alice, &carol_admins, &carol_members);

    let mut step = PolicyHistoryPageReadStep::new(PolicyHistoryPageRead {
        history: PolicyHistoryRead {
            organization_id: ORG_ID.to_owned(),
            principal_type: "organization".to_owned(),
            principal_id: ORG_ID.to_owned(),
            source: PolicyHistorySource::Principal {
                pinned_state_hash: Some(org.head.state_hash.clone()),
                stage_id: None,
            },
            signers: vec![PrincipalPolicySignerKey {
                user_id: alice.user_id.clone(),
                signing_key_fingerprint: alice.sign_fp.clone(),
                signing_public_key: alice.sign_pk.clone(),
            }],
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: 10_000,
        },
        before_version: None,
    });

    // Step 1: Org policy verifies (Alice is pinned).
    assert!(matches!(
        step.step(&mut storage, ORIGIN, NOW, None).unwrap(),
        VerifiedReadProgress::Get(p) if p.contains("/principals/organization/")
    ));
    let org_body = signed_org_policy_page_json(&org);
    assert!(matches!(
        step.step(&mut storage, ORIGIN, NOW, Some(Ok(org_body))).unwrap(),
        VerifiedReadProgress::Get(p) if p.contains("/policy-history")
    ));

    // Step 2: Directory binds org's signed payload naming carol_admins (unpinned Carol).
    let dir_body = json!({
        "organizationId": ORG_ID, "stateHash": org.head.state_hash,
        "beforeVersion": 2, "nextBeforeVersion": null,
        "evidence": {
            "organizationPayloads": [{
                "reference": {
                    "principalType": "organization", "principalId": ORG_ID, "version": 1,
                    "stateHash": org.head.state_hash, "keyEpoch": 1,
                    "keyFingerprint": org.head.key_fingerprint,
                },
                "payload": org.request_json["encryptedPayload"],
            }],
            "groups": [
                { "head": carol_admins.referenced_head_json(), "grant": "grant-admins" },
                { "head": carol_members.referenced_head_json(), "grant": "grant-members" },
            ]
        }
    });
    assert!(matches!(
        step.step(&mut storage, ORIGIN, NOW, Some(Ok(dir_body))).unwrap(),
        VerifiedReadProgress::Get(p) if p.contains("grant-admins")
    ));

    // Step 3: Admins history signed by unpinned Carol -> MissingDependency with flag true.
    let err = step
        .step(
            &mut storage,
            ORIGIN,
            NOW,
            Some(Ok(principal_policy_page_json(&carol_admins))),
        )
        .unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::Keying(ref k)
                if k.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
        ),
        "expected MissingDependency, got {err:?}"
    );
    assert!(step.is_unpinned_signers_only());
}

struct OrgWarmTransparencyFixture {
    log: crate::transparency::tests_proto_transparency::ProtoLogFixture,
    bob: IdentityFixture,
    v2_state_hash: String,
    policy_body: Value,
    alice_body: Value,
    idx_v1: usize,
    idx_v2: usize,
    idx_alice: usize,
}

fn build_org_warm_transparency_fixture(now_iso: &str) -> OrgWarmTransparencyFixture {
    use tearleads_core::keying::enums::ManagedPrincipalKind;
    use tearleads_core::transparency::{PrincipalPolicyHeadLeaf, TransparencyLeaf};

    use crate::transparency::tests_proto_transparency::{
        API_ORIGIN, ProtoLogFixture, build_verified_user_identity,
    };

    let alice = IdentityFixture::generate(11, "22222222-2222-4222-8222-222222222222");
    let bob = IdentityFixture::generate(61, "99999999-9999-4999-8999-999999999999");
    let (_, _, org_v1) =
        super::race_tests::founding_org_for_origin(&bob, API_ORIGIN, ORG_ID, ADMINS_ID, MEMBERS_ID);
    let (_, _, org_v2_tpl) = super::race_tests::founding_org_for_origin(
        &alice, API_ORIGIN, ORG_ID, ADMINS_ID, MEMBERS_ID,
    );
    let mut v1_state = org_v1.request_json["state"].clone();
    v1_state["stateHash"] = json!(org_v1.state_hash);
    let v2_state_hash = "2".repeat(64);
    let mut v2_state = org_v2_tpl.request_json["state"].clone();
    v2_state["version"] = json!(2);
    v2_state["prevStateHash"] = json!(org_v1.state_hash);
    v2_state["previousStateHash"] = json!(org_v1.state_hash);
    v2_state["stateHash"] = json!(v2_state_hash);
    let mut policy_body = principal_policy_page_json(&org_v2_tpl);
    policy_body["currentState"] = v2_state;
    policy_body["previousStates"] = json!([{
        "state": v1_state,
        "projection": [
            { "userId": bob.user_id, "role": "admin" },
            { "userId": alice.user_id, "role": "admin" }
        ]
    }]);

    let mut log = ProtoLogFixture::new([0x41; 32], [0x42; 32]);
    let idx_v1 = log.append(&TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: ORG_ID.to_owned(),
            principal_type: ManagedPrincipalKind::Organization,
            principal_id: ORG_ID.to_owned(),
            policy_version: 1,
            prev_hash: None,
            key_epoch: 1,
            state_hash: org_v1.state_hash.clone(),
            key_fingerprint: org_v1.key_fingerprint.clone(),
        },
    ));
    let idx_v2 = log.append(&TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: ORG_ID.to_owned(),
            principal_type: ManagedPrincipalKind::Organization,
            principal_id: ORG_ID.to_owned(),
            policy_version: 2,
            prev_hash: Some(org_v1.state_hash.clone()),
            key_epoch: 1,
            state_hash: v2_state_hash.clone(),
            key_fingerprint: org_v2_tpl.key_fingerprint.clone(),
        },
    ));
    let (alice_body, alice_leaf, _) = build_verified_user_identity(&alice.user_id, 11, now_iso);
    let idx_alice = log.append(&alice_leaf);

    OrgWarmTransparencyFixture {
        log,
        bob,
        v2_state_hash,
        policy_body,
        alice_body,
        idx_v1,
        idx_v2,
        idx_alice,
    }
}

fn start_org_warm_harness(
    fx: &OrgWarmTransparencyFixture,
) -> (crate::tests_proto_dispatch::ProtoHarness, u64, u64) {
    use tearleads_core::transparency::serialize_transparency_trust_manifest;
    use tearleads_proto::engine::v1::{
        SyncInitRequest, SyncInitResponse, SyncSetSessionRequest, SyncSetSessionResponse,
    };

    use crate::host_bridge::EngineHostCallbacks;
    use crate::tests_proto_dispatch::ProtoHarness;
    use crate::transparency::tests_proto_transparency::API_ORIGIN;

    let mut h = ProtoHarness::open_migrated().unwrap();
    let now_ms = h.host.now_ms();
    let manifest_json = serialize_transparency_trust_manifest(&fx.log.manifest()).unwrap();
    let _: SyncInitResponse = h
        .call(
            "tearleads.engine.v1.EngineSyncService/SyncInit",
            &SyncInitRequest {
                api_origin: API_ORIGIN.to_owned(),
                app_kind: Some("documents".to_owned()),
                user_id: fx.bob.user_id.clone(),
                device_id: "dev-bob".to_owned(),
                transparency_trust_manifest_json: Some(manifest_json),
                loro_lifetime: None,
            },
        )
        .unwrap();
    let _: SyncSetSessionResponse = h
        .call(
            "tearleads.engine.v1.EngineSyncService/SyncSetSession",
            &SyncSetSessionRequest {
                user_id: fx.bob.user_id.clone(),
                token: "tok-warm-exp".to_owned(),
                issued_at_ms: now_ms,
                login_ws_ticket: None,
            },
        )
        .unwrap();
    seed_read_model_head(&h.host, ORG_ID, &fx.v2_state_hash, MEMBERS_ID);

    let mut start_fx = Vec::new();
    {
        let rt = h.state.sync.as_mut().unwrap();
        rt.executor = Some(
            tearleads_engine::sync::executor::DefaultSyncLaneExecutor::new(
                tearleads_engine::sync::mutations::author::ContainerMutationAuthor {
                    organization_id: ORG_ID.to_owned(),
                    signer_user_id: fx.bob.user_id.clone(),
                    signer_device_id: "dev-bob".to_owned(),
                    signer_public_key: fx.bob.sign_pk.clone(),
                    signer_secret_key: zeroize::Zeroizing::new(fx.bob.sign_sk.clone()),
                },
                tearleads_engine::sync::mutations::wraps::CallerUnwrapKeys::default(),
                "documents".to_owned(),
                1,
            ),
        );
        rt.engine.load_organization_pauses(
            tearleads_core::canonical::StringSet::new(),
            tearleads_core::canonical::StringMap::new(),
        );
        rt.checks.org_policy_warm.want(ORG_ID);
        let pass = rt.checks.org_policy_warm.start();
        rt.start_organization_check(
            &h.host,
            OrganizationCheck::OrgPolicyWarm { pass },
            ORG_ID.to_owned(),
            now_ms,
            &mut start_fx,
        );
    }
    let req_policy = start_fx
        .iter()
        .find_map(|eff| match eff {
            HostEffect::SendHttp {
                request_id,
                request,
            } if request.url.contains("/principals/organization/") => Some(*request_id),
            _ => None,
        })
        .expect("expected OrgPolicyWarm /principals/organization policy request");
    (h, now_ms, req_policy)
}

#[test]
fn org_policy_warm_same_tree_size_stale_witness_replay_transitions_sync_status_to_expired() {
    use tearleads_proto::engine::v1::{
        GetSyncStatusRequest, GetSyncStatusResponse,
        TransparencyFreshnessStatus as ProtoTransparencyFreshnessStatus, host_effect,
    };

    use crate::host_bridge::format_epoch_ms_iso;
    use crate::transparency::tests_proto_transparency::{
        LOG_ID, bundle_envelope_json, deliver_json,
    };

    let bootstrap_iso = format_epoch_ms_iso(1_760_000_000_000);
    let mut fx = build_org_warm_transparency_fixture(&bootstrap_iso);
    let (mut h, now_ms, req_policy) = start_org_warm_harness(&fx);
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);

    // Step 1: fresh bundle at treeSize=3 commits fresh pin (status = Verified) and
    // triggers step 2 (`GET /auth/user-identity/{alice}` with `transparency_gate` header).
    fx.policy_body["transparencyProof"] = bundle_envelope_json(&fx.log.bundle_indices(
        3,
        0,
        &now_iso,
        now_unix - 30,
        &[fx.idx_v1, fx.idx_v2],
    ));
    let step1_status = deliver_json(&mut h, req_policy, &fx.policy_body)
        .unwrap()
        .status
        .unwrap();
    assert_eq!(
        step1_status.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );
    let req_identity = step1_status
        .effects
        .iter()
        .find_map(|eff| match &eff.effect {
            Some(host_effect::Effect::SendHttp(http))
                if http.url.contains("/auth/user-identity/") =>
            {
                Some(http.request_id)
            }
            _ => None,
        })
        .expect("expected OrgPolicyWarm /auth/user-identity signer warmup request");

    // Step 2: EXPIRED (>24h) bundle at the SAME treeSize=3 retains the fresher cosignature.
    // OrgPolicyWarm returns None via PolicyWarmOutcome::Retry, so only `note_new_taped_expirations`
    // transitions SyncStatus Verified -> Expired.
    fx.alice_body["transparencyProof"] =
        bundle_envelope_json(
            &fx.log
                .bundle(3, 3, &now_iso, now_unix - 90_000, fx.idx_alice),
        );
    let status = deliver_json(&mut h, req_identity, &fx.alice_body)
        .unwrap()
        .status
        .unwrap();
    assert!(status.last_workflow_result.is_none());
    assert_eq!(
        status.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Expired)
    );
    assert!(
        status
            .transparency_freshness_error
            .as_deref()
            .is_some_and(|msg| msg.contains(LOG_ID))
    );
    let polled: GetSyncStatusResponse = h
        .call(
            "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
            &GetSyncStatusRequest {},
        )
        .unwrap();
    assert_eq!(
        polled.status.unwrap().transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Expired)
    );
}
