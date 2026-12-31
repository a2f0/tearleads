//! Integration test exercising real `resign_stale_personal_entries` inside
//! `PersonalPolicyStageDriver` for a stale staged parent cascading into its
//! nested child container.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::admin::personal_org_rotation::{
    OrgRotationContext, PersonalOrgRotationActor, PersonalOrgRotationEffects, RotationPorts,
};
use crate::admin::personal_org_rotation_acks::{SignedPolicyRequest, VerifiedRotationProjection};
use crate::admin::personal_org_rotation_remat::RekeyPlanState;
use crate::admin::policy_mutations::{PrincipalHeadRef, compute_authored_policy_head};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SessionContext;
use crate::sync::ids::{OrganizationId, PrincipalId};
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_STALE, ContainerMutationContext, ContainerRotationPlan,
    ContainerRotationPlanInput, ContainerShareRecipient, MAX_ROTATION_CONTAINER_REKEYS,
    build_container_rekey_plan, rebase_container_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, make_ctx, make_root_plan, signer_keys_for, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

use super::{
    CarriedRekeySubmitInput, TEST_GROUP_ID, TEST_ORG_ID, TEST_USER_ID, build_personal_policies,
    dummy_head, submit_with_carried_rekeys,
};

#[derive(Default)]
struct ResignTrace {
    uploaded_batches: Vec<Vec<String>>,
    deleted_stages: Vec<String>,
    promote_calls: usize,
}

fn plan_one(
    rng: &mut SplitMixRng,
    projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> ContainerRotationPlan {
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        rng,
        &ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            checkpoints: &RecipientCheckpoints::none(),
            known_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap()
}

struct PersonalResignFixture {
    plan_state: RekeyPlanState,
    parent_v1: Value,
    parent_v2_proj: Value,
    child_v1: Value,
    child_after_parent_v2: Value,
    parent_v2_hash: String,
}

fn build_personal_resign_plan_state(
    actor_rng: &mut TestRng,
    rng: &mut SplitMixRng,
    alice: &UserActor,
    ctx: &ContainerMutationContext<'_>,
) -> PersonalResignFixture {
    let root_create = make_root_plan(actor_rng, TEST_ORG_ID, "ctr-root", alice);
    let parent_raw = folder_in(rng, &root_create.writer_projection, "ctr-parent", alice);
    let (parent_v1, _) = share_container_to(
        rng,
        &parent_raw,
        alice,
        &ContainerShareRecipient::User {
            target: &alice.target,
            access_level: "write",
        },
        "2026-12-28T19:59:00.000Z",
    );
    let child_v1 = folder_in(rng, &parent_v1, "ctr-child", alice);

    let mut temp_keks = StringMap::new();
    let root_plan = plan_one(rng, &root_create.writer_projection, ctx, &temp_keks);
    let _ = temp_keks.insert(
        root_plan.container_key_epoch_id.clone(),
        root_plan.container_kek.clone(),
    );
    let parent_on_root =
        rebase_container_writer_projection(&parent_v1, &root_plan.writer_projection).unwrap();
    let parent_plan = plan_one(rng, &parent_on_root, ctx, &temp_keks);
    let _ = temp_keks.insert(
        parent_plan.container_key_epoch_id.clone(),
        parent_plan.container_kek.clone(),
    );
    let child_on_parent =
        rebase_container_writer_projection(&child_v1, &parent_plan.writer_projection).unwrap();
    let child_plan = plan_one(rng, &child_on_parent, ctx, &temp_keks);
    let _ = temp_keks.insert(
        child_plan.container_key_epoch_id.clone(),
        child_plan.container_kek.clone(),
    );

    let parent_v2_plan = plan_one(rng, &parent_v1, ctx, &StringMap::new());
    let parent_v2_hash = parent_v2_plan.head.manifest_hash.clone();
    let parent_v2_proj = parent_v2_plan.writer_projection;
    let child_after_parent_v2 =
        rebase_container_writer_projection(&child_v1, &parent_v2_proj).unwrap();

    let mut plan_state = RekeyPlanState {
        projections_by_id: BTreeMap::from([
            (
                "ctr-root".to_owned(),
                VerifiedRotationProjection::from_test_value(root_plan.writer_projection.clone()),
            ),
            (
                "ctr-parent".to_owned(),
                VerifiedRotationProjection::from_test_value(parent_plan.writer_projection.clone()),
            ),
            (
                "ctr-child".to_owned(),
                VerifiedRotationProjection::from_test_value(child_plan.writer_projection.clone()),
            ),
        ]),
        authored_paths: vec![
            VerifiedRotationProjection::from_rotation_plan(&root_plan),
            VerifiedRotationProjection::from_rotation_plan(&parent_plan),
            VerifiedRotationProjection::from_rotation_plan(&child_plan),
        ],
        mutations: [root_plan, parent_plan, child_plan]
            .into_iter()
            .map(|p| {
                crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation::new(
                    p.head, p.request,
                )
            })
            .collect(),
        carried_container_ids: ["ctr-parent".to_owned(), "ctr-child".to_owned()]
            .into_iter()
            .collect(),
        temp_keks,
    };
    for i in 0..(MAX_ROTATION_CONTAINER_REKEYS - 1) {
        let cid = format!("ctr-extra-{i:03}");
        plan_state.mutations.push(
            crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation::new(
                dummy_head(&cid),
                json!({ "id": cid }),
            ),
        );
        plan_state
            .authored_paths
            .push(VerifiedRotationProjection::from_test_value(json!({
                "path": [
                    { "state": { "containerId": "ctr-root" } },
                    { "state": { "containerId": cid } }
                ]
            })));
        let _ = plan_state.carried_container_ids.insert(cid);
    }
    PersonalResignFixture {
        plan_state,
        parent_v1,
        parent_v2_proj,
        child_v1,
        child_after_parent_v2,
        parent_v2_hash,
    }
}

fn make_personal_resign_http(
    parent_v2_proj: Value,
    child_v1: Value,
    trace: Arc<Mutex<ResignTrace>>,
) -> impl HttpPort {
    DynamicMockHttp::new(move |req| {
        let body: Value = if req.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&req.body).unwrap()
        };
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            let ids = body["expectedContainerIds"].clone();
            return json_resp(
                201,
                &json!({
                    "stageId": "stage-pers-resign",
                    "expectedContainerIds": ids,
                    "stagedContainerIds": [],
                    "missingContainerIds": ids,
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            );
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/stage-pers-resign/chunks") {
            let ids: Vec<String> = body["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["containerId"].as_str().unwrap().to_owned())
                .collect();
            trace.lock().unwrap().uploaded_batches.push(ids);
            return json_resp(
                200,
                &json!({
                    "stageId": "stage-pers-resign",
                    "expectedContainerIds": [],
                    "stagedContainerIds": [],
                    "missingContainerIds": [],
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            );
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            return encode_container_query_response(&[&parent_v2_proj, &child_v1]);
        }
        if req.method == HttpMethod::Delete {
            let sid = req.url.rsplit('/').next().unwrap().to_owned();
            trace.lock().unwrap().deleted_stages.push(sid);
            return json_resp(204, &Value::Null);
        }
        assert!(req.url.ends_with("/policy-commit"));
        let mut t = trace.lock().unwrap();
        t.promote_calls += 1;
        if t.promote_calls == 1 {
            return status_resp(
                409,
                &json!({
                    "code": CODE_CARRIED_REKEY_STAGE_STALE,
                    "error": "parent stale",
                    "staleContainerIds": ["ctr-parent"]
                }),
            );
        }
        let grp_head = compute_authored_policy_head(&body["groupPolicy"]).unwrap();
        let org_head = compute_authored_policy_head(&body["organizationPolicy"]).unwrap();
        let to_receipt = |h: &PrincipalHeadRef| {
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
    })
}

fn run_personal_resign_scenario(
    dir_name: &str,
    seed: u8,
    serve_advanced_parent: bool,
) -> (
    Result<(), crate::sync::SyncError>,
    RekeyPlanState,
    ResignTrace,
    String,
) {
    let dir = TempTestDir::new(dir_name);
    let mut db = open_chacha_db(&dir, "client.db", seed);
    let mut actor_rng = TestRng(seed.wrapping_add(25));
    let mut rng = SplitMixRng(0xCAFE_0000 | u64::from(seed));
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
    let mut fx = build_personal_resign_plan_state(&mut actor_rng, &mut rng, &alice, &ctx);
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
    let trace = Arc::new(Mutex::new(ResignTrace::default()));
    let (served_parent, served_child) = if serve_advanced_parent {
        (fx.parent_v2_proj, fx.child_after_parent_v2)
    } else {
        (fx.parent_v1, fx.child_v1)
    };
    let mut http = make_personal_resign_http(served_parent, served_child, Arc::clone(&trace));
    let clock = FixedClock(5_500);
    let mut client = AdminHttpClient::new("https://api.test", &mut http, &clock).unwrap();
    let _ = client.set_session(SessionContext {
        user_id: TEST_USER_ID.to_owned(),
        token: "tok".to_owned(),
        issued_at_ms: 5_500,
        login_ws_ticket: None,
    });
    let mut held = HeldProjectionCitations::default();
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
        &mut fx.plan_state,
        &mut effects,
    )
    .map(|_| ());
    drop(client);
    drop(http);
    let final_trace = Arc::try_unwrap(trace).ok().unwrap().into_inner().unwrap();
    (res, fx.plan_state, final_trace, fx.parent_v2_hash)
}

#[test]
fn personal_policy_stage_driver_resigns_stale_parent_and_cascades_to_child() {
    let (res, plan_state, trace, parent_v2_hash) =
        run_personal_resign_scenario("personal-stage-resign", 12, true);
    assert!(res.is_ok(), "{res:?}");
    assert_eq!(trace.promote_calls, 2);
    assert_eq!(trace.deleted_stages, Vec::<String>::new());
    assert_eq!(
        trace.uploaded_batches.last().unwrap(),
        &vec!["ctr-parent".to_owned(), "ctr-child".to_owned()]
    );
    assert_eq!(plan_state.mutations[1].head.epoch, 4);
    assert_eq!(
        plan_state.mutations[1]
            .request
            .pointer("/event/previousManifestHash")
            .and_then(Value::as_str),
        Some(parent_v2_hash.as_str())
    );
    assert_eq!(
        plan_state.mutations[2]
            .head
            .state
            .get("parentManifestHash")
            .and_then(Value::as_str),
        Some(plan_state.mutations[1].head.manifest_hash.as_str())
    );
    let new_parent_kek_id = plan_state.mutations[1]
        .request
        .pointer("/keyEpoch/id")
        .and_then(Value::as_str)
        .unwrap();
    assert_eq!(
        plan_state.mutations[2]
            .request
            .pointer("/parentKekRef/containerKeyEpochId")
            .and_then(Value::as_str),
        Some(new_parent_kek_id)
    );
}

#[test]
fn personal_policy_stage_driver_returns_citations_when_stale_head_unchanged() {
    // Serve unchanged parent_v1 (same manifestHash): staleness came from a cited policy/user.
    let (res, _plan_state, trace, _parent_v2_hash) =
        run_personal_resign_scenario("personal-stage-unchanged", 13, false);
    let err = res.unwrap_err();
    assert!(err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_STALE));
    assert_eq!(
        trace.promote_calls, 1,
        "must not spin 3 futile resign rounds"
    );
    assert_eq!(trace.deleted_stages, vec!["stage-pers-resign"]);
    let crate::sync::SyncError::HttpStatus(http_err) = err else {
        panic!("expected HttpStatus");
    };
    let body = http_err.body.unwrap();
    assert_eq!(
        body["staleContainerIds"],
        json!(["ctr-parent", "ctr-child"])
    );
    assert_eq!(body["userIds"], json!([TEST_USER_ID]));
    assert_eq!(body["principalHeads"], json!([]));
}

#[test]
fn personal_org_rotation_retries_404_stage_not_found_and_backs_off_on_limit_reached() {
    use crate::admin::personal_org_rotation::rotate_personal_org_after_device_removal;
    use crate::admin::policy_types::PrincipalGrantEntry;
    use crate::admin::tests::admin_personal_org_rotation_fixtures::{
        NOW_ISO, NOW_MS, ORG_ID, StatefulPersonalOrgHttp, container_owner,
    };
    use crate::admin::tests::admin_personal_org_rotation_tests::{
        admin_client, build_user_keys_map, setup_with_admin_grants,
    };
    use crate::sync::mutations::{
        CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
        CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    };

    let build_staged = |seed: u8, child_seed: u64| {
        let mut rng = TestRng(seed);
        let root_id = "55555555-5555-4555-8555-555555555555";
        let grant = PrincipalGrantEntry {
            container_id: root_id.to_owned(),
            access_level: "admin".to_owned(),
        };
        let (root, d1, mut db, d3, db3, mut http) = setup_with_admin_grants(&mut rng, &[grant]);
        let mut mat = build_user_keys_map(&mut db);
        let alice = container_owner(&mut rng, &mut mat);
        let root_proj = make_root_plan(&mut rng, ORG_ID, root_id, &alice).writer_projection;
        http.container = root_proj.clone();
        let mut child_rng = SplitMixRng(child_seed);
        for i in 0..=MAX_ROTATION_CONTAINER_REKEYS {
            let cid = format!("66666666-6666-4666-8666-{i:012}");
            let child = folder_in(&mut child_rng, &root_proj, &cid, &alice);
            let _ = http.extra_containers.insert(cid.clone(), child);
            http.require_carried_ids.push(cid);
        }
        (rng, root, d1, db, d3, db3, mat, http)
    };
    let clock = FixedClock(NOW_MS);
    let run_rot = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                   http: &mut StatefulPersonalOrgHttp,
                   rng: &mut TestRng,
                   actor: &PersonalOrgRotationActor<'_>| {
        let mut held = HeldProjectionCitations::default();
        let mut client = admin_client(http, &clock);
        let mut ports = RotationPorts {
            storage: db,
            client: &mut client,
            crypto: &PureRustBulkCrypto,
            rng,
            held: &mut held,
        };
        rotate_personal_org_after_device_removal(
            &mut ports,
            &OrgRotationContext {
                actor,
                organization_id: OrganizationId::new(ORG_ID),
                now_ms: NOW_MS,
                now_iso: NOW_ISO,
            },
            None,
        )
    };

    // 404 carried_rekey_stage_not_found during real staged chunk upload retries cleanly.
    let (mut rng1, root1, _d1, mut db1, _d3, _db3, mat1, mut http1) = build_staged(71, 0x57A6_0404);
    http1.stage_chunk_refusals = vec![(404, CODE_CARRIED_REKEY_STAGE_NOT_FOUND.to_owned())];
    let actor1 = mat1.actor(&root1);
    let outcome = run_rot(&mut db1, &mut http1, &mut rng1, &actor1).unwrap();
    assert!(outcome.rotated_admins && outcome.rotated_members);
    assert_eq!(http1.commit_count, 2);
    assert_eq!(http1.stage_creates, 2);
    assert!(http1.stage_chunk_puts >= 6);

    // 409 limit_reached & target_mismatch on POST /carried-rekey-stages must not spin retries.
    for (seed, child_seed, code) in [
        (72, 0x57A6_0409, CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED),
        (73, 0x57A6_0410, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH),
    ] {
        let (mut rng2, root2, _d1b, mut db2, _d3b, _db3b, mat2, mut http2) =
            build_staged(seed, child_seed);
        http2.stage_create_refusals = vec![(409, code.to_owned())];
        let actor2 = mat2.actor(&root2);
        let err = run_rot(&mut db2, &mut http2, &mut rng2, &actor2).unwrap_err();
        assert!(err.is_conflict_with_code(code));
        assert_eq!(http2.stage_creates, 1);
        assert_eq!(http2.stage_chunk_puts, 0);
        assert_eq!(http2.commit_count, 0);
    }
}
