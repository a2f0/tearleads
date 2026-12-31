//! Integration tests exercising `PersonalPolicyStageDriver` inside
//! `submit_with_carried_rekeys` (commit, definite refusal abandon, and
//! `OutcomeUnknown` stage preservation).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SessionContext;
use crate::sync::mutations::{ContainerMutationPlanHead, MAX_ROTATION_CONTAINER_REKEYS};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, make_ctx, signer_keys_for, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};
use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;
use tearleads_core::canonical::StringMap;

use super::super::http::AdminHttpClient;
use super::super::personal_org_rotation::{
    PersonalOrgRotationActor, PersonalOrgRotationEffects, RotationPorts,
};
use super::super::personal_org_rotation_acks::{SignedPolicyRequest, VerifiedRotationProjection};
use super::super::personal_org_rotation_remat::RekeyPlanState;
use super::super::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, MemberEncryptionTarget,
    PrincipalProjectionEntry, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, compute_authored_policy_head,
};
use super::{CarriedRekeySubmitInput, submit_with_carried_rekeys};
use crate::sync::ids::{OrganizationId, PrincipalId};

const TEST_ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const TEST_GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const TEST_MEMBER_GROUP_ID: &str = "44444444-4444-4444-8444-444444444444";
const TEST_USER_ID: &str = "33333333-3333-4333-8333-333333333333";

fn dummy_head(cid: &str) -> ContainerMutationPlanHead {
    ContainerMutationPlanHead {
        container_id: cid.to_owned(),
        organization_id: TEST_ORG_ID.to_owned(),
        parent_id: None,
        metadata_document_id: format!("meta-{cid}"),
        system_slot: None,
        epoch: 2,
        event_hash: "a".repeat(64),
        manifest_hash: "b".repeat(64),
        body: json!({}),
        event: json!({}),
        manifest: json!({}),
        state: json!({}),
        key_epoch: None,
        keyring: None,
        previous_keyring: None,
        wraps: Vec::new(),
        effective_access_level: "write".to_owned(),
    }
}

fn build_257_plan_state() -> RekeyPlanState {
    use crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;

    let mut state = RekeyPlanState::default();
    state.mutations.push(PlannedContainerMutation::new(
        dummy_head("ctr-direct"),
        json!({ "id": "ctr-direct" }),
    ));
    state
        .authored_paths
        .push(VerifiedRotationProjection::from_test_value(
            json!({ "path": [{ "state": { "containerId": "ctr-direct" } }] }),
        ));
    for i in 0..=MAX_ROTATION_CONTAINER_REKEYS {
        let cid = format!("ctr-carried-{i:03}");
        state.mutations.push(PlannedContainerMutation::new(
            dummy_head(&cid),
            json!({ "id": cid }),
        ));
        state
            .authored_paths
            .push(VerifiedRotationProjection::from_test_value(json!({
                "path": [
                    { "state": { "containerId": "ctr-direct" } },
                    { "state": { "containerId": cid } }
                ]
            })));
        let _ = state.carried_container_ids.insert(cid);
    }
    state
}

#[derive(Clone, Copy)]
enum CommitBehavior {
    Commit,
    Refuse409,
    Unknown500,
    Chunk500,
    Chunk404StageNotFound,
}

#[derive(Default)]
struct DriverTrace {
    chunk_sizes: Vec<usize>,
    deleted_stages: Vec<String>,
    seen_stage_id: Option<String>,
    seen_inline_count: Option<usize>,
}

fn handle_stage_chunk_put(
    behavior: CommitBehavior,
    body: &Value,
    trace: &Mutex<DriverTrace>,
) -> tearleads_client::ports::HttpResponse {
    let len = body["entries"].as_array().unwrap().len();
    trace.lock().unwrap().chunk_sizes.push(len);
    if matches!(behavior, CommitBehavior::Chunk500) {
        return status_resp(500, &json!({ "error": "chunk failed" }));
    }
    if matches!(behavior, CommitBehavior::Chunk404StageNotFound) {
        return status_resp(
            404,
            &json!({
                "code": crate::sync::mutations::CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
                "error": "stage swept"
            }),
        );
    }
    json_resp(
        200,
        &json!({
            "stageId": "stage-pers-1",
            "expectedContainerIds": [],
            "stagedContainerIds": [],
            "missingContainerIds": [],
            "staleContainerIds": [],
            "expiresAt": "2026-12-28T20:15:00.000Z"
        }),
    )
}

fn make_personal_stage_http(
    behavior: CommitBehavior,
    trace: Arc<Mutex<DriverTrace>>,
) -> impl tearleads_client::ports::HttpPort {
    DynamicMockHttp::new(move |req| {
        let body: Value = if req.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&req.body).unwrap()
        };
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            assert_eq!(body["targetKind"], "principal_policy");
            assert_eq!(body["targetPrincipalId"], TEST_GROUP_ID);
            let ids = body["expectedContainerIds"].clone();
            return json_resp(
                201,
                &json!({
                    "stageId": "stage-pers-1",
                    "expectedContainerIds": ids,
                    "stagedContainerIds": [],
                    "missingContainerIds": ids,
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            );
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/stage-pers-1/chunks") {
            return handle_stage_chunk_put(behavior, &body, &trace);
        }
        if req.method == HttpMethod::Delete && req.url.ends_with("/stage-pers-1") {
            trace
                .lock()
                .unwrap()
                .deleted_stages
                .push("stage-pers-1".to_owned());
            return json_resp(204, &Value::Null);
        }
        assert!(req.url.ends_with(&format!(
            "/organizations/{TEST_ORG_ID}/groups/{TEST_GROUP_ID}/policy-commit"
        )));
        {
            let mut t = trace.lock().unwrap();
            t.seen_stage_id = body["groupPolicy"]["carriedRekeyStageId"]
                .as_str()
                .map(str::to_owned);
            t.seen_inline_count = body["groupPolicy"]["containerMutations"]
                .as_array()
                .map(Vec::len);
        }
        match behavior {
            CommitBehavior::Commit => {
                let grp_head = compute_authored_policy_head(&body["groupPolicy"]).unwrap();
                let org_head = compute_authored_policy_head(&body["organizationPolicy"]).unwrap();
                let to_receipt = |h: &super::super::policy_mutations::PrincipalHeadRef| {
                    json!({
                        "createdAt": "2026-12-28T20:00:00.000Z",
                        "head": {
                            "principalType": h.principal_type,
                            "principalId": h.principal_id,
                            "version": h.version,
                            "keyEpoch": h.key_epoch,
                            "stateHash": h.state_hash,
                            "keyFingerprint": h.key_fingerprint
                        },
                        "containerMutations": []
                    })
                };
                json_resp(
                    200,
                    &json!({
                        "groupPolicy": to_receipt(&grp_head),
                        "organizationPolicy": to_receipt(&org_head)
                    }),
                )
            }
            CommitBehavior::Refuse409 => status_resp(
                409,
                &json!({ "code": "principal_policy_conflict", "error": "conflict" }),
            ),
            CommitBehavior::Unknown500
            | CommitBehavior::Chunk500
            | CommitBehavior::Chunk404StageNotFound => {
                status_resp(500, &json!({ "error": "server error" }))
            }
        }
    })
}

fn build_personal_policies(rng: &mut SplitMixRng, alice: &UserActor) -> (Value, Value) {
    let signer = PrincipalSigner {
        user_id: TEST_USER_ID,
        device_id: "root",
        signing_public_key: &alice.author.signer_public_key,
        signing_secret_key: &alice.author.signer_secret_key,
        checkpoints: RecipientCheckpoints::none(),
    };
    let proj_entry = PrincipalProjectionEntry {
        user_id: TEST_USER_ID.to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: alice.target.key_fingerprint.clone(),
    };
    let member_target = MemberEncryptionTarget {
        user_id: TEST_USER_ID.to_owned(),
        user_key_epoch: u64::from(alice.target.user_key_epoch),
        user_device_state_hash: alice.target.user_device_state_hash.clone(),
        public_key: alice.target.public_key.clone(),
    };
    let make_grp = |rng: &mut SplitMixRng, gid: &str| {
        build_initial_group_policy(
            rng,
            &signer,
            &InitialGroupPolicyInput {
                group_id: gid,
                payload_ciphertext: "ct-grp",
                initial_projection: std::slice::from_ref(&proj_entry),
                initial_member_targets: std::slice::from_ref(&member_target),
                initial_grants: &[],
                external_authority: None,
                signed_at: "2026-12-28T20:00:00.000Z",
            },
        )
        .unwrap()
    };
    let grp = make_grp(rng, TEST_GROUP_ID);
    let mem = make_grp(rng, TEST_MEMBER_GROUP_ID);
    let group_heads = [grp.head.clone(), mem.head];
    let org = build_initial_organization_policy(
        rng,
        &signer,
        &InitialOrgPolicyInput {
            organization_id: TEST_ORG_ID,
            admin_group_id: TEST_GROUP_ID,
            member_group_id: TEST_MEMBER_GROUP_ID,
            group_heads: &group_heads,
            founder_projection: &proj_entry,
            founder_target: &member_target,
            signed_at: "2026-12-28T20:00:00.000Z",
        },
    )
    .unwrap();
    (grp.request_json, org.request_json)
}

fn run_personal_driver_case(
    behavior: CommitBehavior,
) -> (Result<(), crate::sync::SyncError>, DriverTrace) {
    let dir = TempTestDir::new("personal-stage-drv");
    let mut db = open_chacha_db(&dir, "client.db", 11);
    let mut actor_rng = TestRng(31);
    let mut rng = SplitMixRng(0xCAFE_0031);
    let alice = UserActor::new(&mut actor_rng, TEST_ORG_ID, TEST_USER_ID, "dev-a");
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([(TEST_USER_ID.to_owned(), alice.target.clone())]);
    let group_policies = StringMap::new();
    let signers = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signers,
    );
    let actor = PersonalOrgRotationActor {
        user_id: TEST_USER_ID,
        root_signing_public_key: &alice.author.signer_public_key,
        root_recovery_public_key: &alice.target.public_key,
        signer_device_id: "root",
        device_id: None,
        signer_signing_public_key: &alice.author.signer_public_key,
        signer_signing_secret_key: &alice.author.signer_secret_key,
        user_secret_keys_by_fingerprint: StringMap::new(),
    };
    let (grp_req, org_req) = build_personal_policies(&mut rng, &alice);

    let trace = Arc::new(Mutex::new(DriverTrace::default()));
    let mut http = make_personal_stage_http(behavior, Arc::clone(&trace));
    let clock = FixedClock(5_000);
    let mut client = AdminHttpClient::new("https://api.test", &mut http, &clock).unwrap();
    let _ = client.set_session(SessionContext {
        user_id: TEST_USER_ID.to_owned(),
        token: "tok".to_owned(),
        issued_at_ms: 5_000,
        login_ws_ticket: None,
    });
    let mut held = HeldProjectionCitations::default();
    let mut plan_state = build_257_plan_state();
    let mut effects = PersonalOrgRotationEffects::default();
    let mut ports = RotationPorts {
        storage: &mut db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held: &mut held,
    };
    let org_policy_req = SignedPolicyRequest::from_test_value(org_req);
    let res = submit_with_carried_rekeys(
        &mut ports,
        &ctx,
        CarriedRekeySubmitInput {
            actor: &actor,
            organization_id: OrganizationId::new(TEST_ORG_ID),
            group_id: PrincipalId::new(TEST_GROUP_ID),
            group_policy_req: SignedPolicyRequest::from_test_value(grp_req),
            org_policy_req: &org_policy_req,
        },
        &mut plan_state,
        &mut effects,
    )
    .map(|_| ());
    let snapshot = std::mem::take(&mut *trace.lock().unwrap());
    (res, snapshot)
}

#[test]
fn personal_policy_stage_driver_commits_abandons_on_refusal_and_preserves_on_outcome_unknown() {
    let (ok, trace) = run_personal_driver_case(CommitBehavior::Commit);
    assert!(ok.is_ok(), "{ok:?}");
    assert_eq!(trace.chunk_sizes, vec![64, 64, 64, 64, 1]);
    assert_eq!(trace.seen_stage_id.as_deref(), Some("stage-pers-1"));
    assert_eq!(trace.seen_inline_count, Some(1));
    assert_eq!(trace.deleted_stages, Vec::<String>::new());

    let (refused, trace) = run_personal_driver_case(CommitBehavior::Refuse409);
    assert!(refused.is_err());
    assert_eq!(trace.deleted_stages, vec!["stage-pers-1"]);

    let (unknown, trace) = run_personal_driver_case(CommitBehavior::Unknown500);
    assert!(unknown.is_err());
    assert_eq!(
        trace.deleted_stages,
        Vec::<String>::new(),
        "OutcomeUnknown must leave stage-pers-1 alive for journal replay"
    );

    let (chunk_err, trace) = run_personal_driver_case(CommitBehavior::Chunk500);
    assert!(chunk_err.is_err());
    assert_eq!(
        trace.deleted_stages,
        vec!["stage-pers-1"],
        "chunk 500 failure must still abandon stage-pers-1"
    );

    let (chunk_404, _trace) = run_personal_driver_case(CommitBehavior::Chunk404StageNotFound);
    let err = chunk_404.unwrap_err();
    assert!(crate::sync::mutations::is_stage_overtaken_conflict(&err));
    assert!(crate::sync::mutations::is_retryable_stage_conflict(&err));
}

#[path = "personal_org_rotation_staged_resign_tests.rs"]
mod resign_tests;
