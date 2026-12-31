#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort};
use tearleads_core::canonical::StringMap;

use super::sync_container_query_helpers::encode_container_query_response;
use super::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, ack_from_mutation_request, authed_mock_client,
    make_ctx, make_root_plan, signer_keys_for, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::carried_rekey_stages_submit::{
    StagedRotationContext, StagedRotationState, submit_staged_rotation_carrying_descendants,
};
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
    CODE_CARRIED_REKEY_STAGE_STALE, CarriedRekeyPorts, ChildContainerCreateInput,
    ContainerMutationContext, ContainerRotationPlan, ContainerRotationPlanInput,
    VerifiedWriterProjection, build_child_container_create_plan, build_container_rekey_plan,
    plan_carried_descendant_rekeys,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

struct MidLeafFixture {
    mid_proj: Value,
    mid_v2_proj: Value,
    mid_v2_state: Value,
    leaf_proj: Value,
    leaf_state: Value,
    primary_plan: ContainerRotationPlan,
}

fn build_mid_leaf_fixture(
    rng: &mut SplitMixRng,
    root_proj: &Value,
    alice: &UserActor,
    ctx: &ContainerMutationContext<'_>,
) -> MidLeafFixture {
    let crypto = PureRustBulkCrypto;
    let empty_keks = StringMap::new();
    let mid = build_child_container_create_plan(
        &crypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-mid"),
            metadata_document_id: Some("meta-mid"),
            system_slot: None,
            parent_projection: root_proj,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let leaf = build_child_container_create_plan(
        &crypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-leaf"),
            metadata_document_id: Some("meta-leaf"),
            system_slot: None,
            parent_projection: &mid.writer_projection,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let mid_v2 = build_container_rekey_plan(
        &crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &mid.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let primary_plan = build_container_rekey_plan(
        &crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: root_proj,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    MidLeafFixture {
        mid_proj: mid.writer_projection,
        mid_v2_proj: mid_v2.writer_projection,
        mid_v2_state: mid_v2.head.state,
        leaf_proj: leaf.writer_projection,
        leaf_state: leaf.head.state,
        primary_plan,
    }
}

fn stage_status_json(stage_id: &str, staged: bool) -> Value {
    let ids = json!(["ctr-mid", "ctr-leaf"]);
    json!({
        "stageId": stage_id,
        "expectedContainerIds": ids,
        "stagedContainerIds": if staged { ids.clone() } else { json!([]) },
        "missingContainerIds": if staged { json!([]) } else { ids },
        "staleContainerIds": [],
        "expiresAt": "2026-12-28T20:15:00.000Z"
    })
}

fn make_resign_stage_http(
    root_s: Value,
    mid_v2_s: Value,
    mid_v2_proj: Value,
    leaf_s: Value,
    uploaded_batches: Arc<Mutex<Vec<Vec<String>>>>,
) -> impl HttpPort {
    let staged_reqs: Arc<Mutex<BTreeMap<String, Value>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let promote_attempt = Arc::new(Mutex::new(0_usize));
    DynamicMockHttp::new(move |req| {
        let body: Value = if req.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&req.body).unwrap()
        };
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            assert_eq!(body["targetKind"], "container_rotation");
            assert_eq!(body["targetContainerId"], "ctr-root");
            return json_resp(201, &stage_status_json("stage-1", false));
        }
        if req.method == HttpMethod::Put
            && req
                .url
                .ends_with("/containers/carried-rekey-stages/stage-1/chunks")
        {
            let entries = body["entries"].as_array().unwrap();
            let mut ids = Vec::new();
            let mut store = staged_reqs.lock().unwrap();
            for entry in entries {
                let cid = entry["containerId"].as_str().unwrap().to_owned();
                ids.push(cid.clone());
                let _ = store.insert(cid, entry["request"].clone());
            }
            uploaded_batches.lock().unwrap().push(ids);
            return json_resp(200, &stage_status_json("stage-1", true));
        }
        if req.method == HttpMethod::Delete
            && req
                .url
                .ends_with("/containers/carried-rekey-stages/stage-1")
        {
            return json_resp(200, &json!({ "deleted": true }));
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            assert_eq!(body["containerIds"], json!(["ctr-mid"]));
            return encode_container_query_response(&[&mid_v2_proj]);
        }
        assert!(req.url.ends_with("/containers/ctr-root/rekey"));
        assert_eq!(body["carriedRekeyStageId"], "stage-1");
        assert!(body.get("containerRekeys").is_none());
        let mut attempt = promote_attempt.lock().unwrap();
        *attempt += 1;
        if *attempt == 1 {
            return status_resp(
                409,
                &json!({
                    "code": CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
                    "error": "missing leaf",
                    "missingContainerIds": ["ctr-leaf"]
                }),
            );
        }
        if *attempt == 2 {
            return status_resp(
                409,
                &json!({
                    "code": CODE_CARRIED_REKEY_STAGE_STALE,
                    "error": "mid advanced",
                    "staleContainerIds": ["ctr-mid"]
                }),
            );
        }
        let store = staged_reqs.lock().unwrap();
        let mut ack = ack_from_mutation_request(&body, Some(&root_s), None, None, None);
        let mid_ack = ack_from_mutation_request(
            &store["ctr-mid"],
            Some(&mid_v2_s),
            None,
            Some("ctr-root"),
            None,
        );
        let leaf_ack = ack_from_mutation_request(
            &store["ctr-leaf"],
            Some(&leaf_s),
            None,
            Some("ctr-mid"),
            None,
        );
        ack["containerRekeys"] = json!([mid_ack, leaf_ack]);
        json_resp(200, &ack)
    })
}

fn make_abort_stage_http(abandoned: Arc<Mutex<bool>>) -> impl HttpPort {
    DynamicMockHttp::new(move |req| {
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            return json_resp(201, &stage_status_json("stage-abort", false));
        }
        if req.method == HttpMethod::Put {
            return json_resp(200, &stage_status_json("stage-abort", true));
        }
        if req.method == HttpMethod::Delete
            && req
                .url
                .ends_with("/containers/carried-rekey-stages/stage-abort")
        {
            *abandoned.lock().unwrap() = true;
            return json_resp(204, &Value::Null);
        }
        status_resp(
            409,
            &json!({
                "code": CODE_CARRIED_REKEY_STAGE_EXPIRED,
                "error": "expired"
            }),
        )
    })
}

#[test]
fn staged_rotation_resigns_cascading_stale_recovers_incomplete_and_abandons_on_abort() {
    let dir = TempTestDir::new("ctr-stage-resign");
    let mut db = open_chacha_db(&dir, "client.db", 5);
    let crypto = PureRustBulkCrypto;
    let mut actor_rng = TestRng(79);
    let mut rng = SplitMixRng(0x5e71_0079_feed_babe);
    let alice = UserActor::new(&mut actor_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut actor_rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let empty_keks = StringMap::new();
    let fix = build_mid_leaf_fixture(&mut rng, &root.writer_projection, &alice, &ctx);
    let initial_served = BTreeMap::from([
        (
            "ctr-mid".to_owned(),
            VerifiedWriterProjection::from_test_value(fix.mid_proj.clone()),
        ),
        (
            "ctr-leaf".to_owned(),
            VerifiedWriterProjection::from_test_value(fix.leaf_proj.clone()),
        ),
    ]);
    let expected_ids = vec!["ctr-mid".to_owned(), "ctr-leaf".to_owned()];
    let mut query_http = DynamicMockHttp::new({
        let (mid_p, leaf_p) = (fix.mid_proj.clone(), fix.leaf_proj.clone());
        move |_| encode_container_query_response(&[&mid_p, &leaf_p])
    });
    let (clock, mut held) = (FixedClock(8_000), HeldProjectionCitations::default());
    let mut query_client = authed_mock_client(&mut query_http, &clock);
    let initial_plans = plan_carried_descendant_rekeys(
        &mut CarriedRekeyPorts::new(&mut db, &mut query_client, &crypto, &mut rng, &mut held),
        &fix.primary_plan,
        &expected_ids,
        &ctx,
        &empty_keks,
    )
    .unwrap();
    let uploaded_batches = Arc::new(Mutex::new(Vec::new()));
    let mut stage_http = make_resign_stage_http(
        root.head.state,
        fix.mid_v2_state,
        fix.mid_v2_proj,
        fix.leaf_state,
        Arc::clone(&uploaded_batches),
    );
    let staged_ctx = StagedRotationContext {
        endpoint_path: "/containers/ctr-root/rekey",
        primary_plan: &fix.primary_plan,
        expected_ids: &expected_ids,
        ctx: &ctx,
        base_known_keks: &empty_keks,
    };
    let mut stage_client = authed_mock_client(&mut stage_http, &clock);
    let submitted = submit_staged_rotation_carrying_descendants(
        &mut CarriedRekeyPorts::new(&mut db, &mut stage_client, &crypto, &mut rng, &mut held),
        &staged_ctx,
        StagedRotationState {
            served_by_id: initial_served.clone(),
            carried_plans: initial_plans,
        },
    )
    .unwrap();
    assert_eq!(submitted.ack.carried_rekeys.len(), 2);
    assert_eq!(submitted.carried_plans[0].head.epoch, 3);
    assert_eq!(
        submitted.carried_plans[1].request["parentKekRef"]["containerKeyEpochId"].as_str(),
        Some(submitted.carried_plans[0].container_key_epoch_id.as_str())
    );
    assert_eq!(uploaded_batches.lock().unwrap().len(), 3);
    assert_eq!(uploaded_batches.lock().unwrap()[1], vec!["ctr-leaf"]);
    assert_eq!(
        uploaded_batches.lock().unwrap()[2],
        vec!["ctr-mid", "ctr-leaf"]
    );
    let abandoned = Arc::new(Mutex::new(false));
    let mut abort_http = make_abort_stage_http(Arc::clone(&abandoned));
    let mut abort_client = authed_mock_client(&mut abort_http, &clock);
    let err = submit_staged_rotation_carrying_descendants(
        &mut CarriedRekeyPorts::new(&mut db, &mut abort_client, &crypto, &mut rng, &mut held),
        &staged_ctx,
        StagedRotationState {
            served_by_id: initial_served,
            carried_plans: submitted.carried_plans,
        },
    )
    .unwrap_err();
    assert!(err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_EXPIRED));
    assert!(*abandoned.lock().unwrap());
}

#[test]
fn staged_rotation_abandons_stage_after_chunk_500_error() {
    let dir = TempTestDir::new("ctr-stage-500");
    let mut db = open_chacha_db(&dir, "client-500.db", 6);
    let crypto = PureRustBulkCrypto;
    let mut actor_rng = TestRng(83);
    let mut rng = SplitMixRng(0x5e71_0500_feed_babe);
    let alice = UserActor::new(&mut actor_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut actor_rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let empty_keks = StringMap::new();
    let fix = build_mid_leaf_fixture(&mut rng, &root.writer_projection, &alice, &ctx);
    let initial_served = BTreeMap::from([
        (
            "ctr-mid".to_owned(),
            VerifiedWriterProjection::from_test_value(fix.mid_proj.clone()),
        ),
        (
            "ctr-leaf".to_owned(),
            VerifiedWriterProjection::from_test_value(fix.leaf_proj.clone()),
        ),
    ]);
    let expected_ids = vec!["ctr-mid".to_owned(), "ctr-leaf".to_owned()];
    let mut query_http = DynamicMockHttp::new({
        let (mid_p, leaf_p) = (fix.mid_proj, fix.leaf_proj);
        move |_| encode_container_query_response(&[&mid_p, &leaf_p])
    });
    let (clock, mut held) = (FixedClock(8_000), HeldProjectionCitations::default());
    let mut query_client = authed_mock_client(&mut query_http, &clock);
    let chunk_plans = plan_carried_descendant_rekeys(
        &mut CarriedRekeyPorts::new(&mut db, &mut query_client, &crypto, &mut rng, &mut held),
        &fix.primary_plan,
        &expected_ids,
        &ctx,
        &empty_keks,
    )
    .unwrap();
    let chunk_abandoned = Arc::new(Mutex::new(false));
    let mut chunk_500_http = DynamicMockHttp::new({
        let chunk_abandoned = Arc::clone(&chunk_abandoned);
        move |req| {
            if req.method == HttpMethod::Post
                && req.url.ends_with("/containers/carried-rekey-stages")
            {
                return json_resp(201, &stage_status_json("stage-500", false));
            }
            if req.method == HttpMethod::Put {
                return status_resp(500, &json!({ "error": "transient chunk 500" }));
            }
            if req.method == HttpMethod::Delete && req.url.ends_with("/stage-500") {
                *chunk_abandoned.lock().unwrap() = true;
                return json_resp(204, &Value::Null);
            }
            panic!("unexpected request: {:?} {}", req.method, req.url);
        }
    });
    let mut chunk_client = authed_mock_client(&mut chunk_500_http, &clock);
    let chunk_err = submit_staged_rotation_carrying_descendants(
        &mut CarriedRekeyPorts::new(&mut db, &mut chunk_client, &crypto, &mut rng, &mut held),
        &StagedRotationContext {
            endpoint_path: "/containers/ctr-root/rekey",
            primary_plan: &fix.primary_plan,
            expected_ids: &expected_ids,
            ctx: &ctx,
            base_known_keks: &empty_keks,
        },
        StagedRotationState {
            served_by_id: initial_served,
            carried_plans: chunk_plans,
        },
    )
    .unwrap_err();
    assert!(chunk_err.is_http_status(500));
    assert!(
        *chunk_abandoned.lock().unwrap(),
        "chunk 500 must abandon stage-500"
    );
}
