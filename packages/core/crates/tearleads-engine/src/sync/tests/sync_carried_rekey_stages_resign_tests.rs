#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort};
use tearleads_core::canonical::StringMap;

use super::sync_container_query_helpers::encode_container_query_response;
use super::sync_container_test_helpers::{
    ContainerCtxBundle, ContainerTestDb, DynamicMockHttp, SplitMixRng, UserActor,
    ack_from_mutation_request, authed_mock_client, make_mid_leaf_plans, make_rekey_plan,
    make_root_plan, make_stage_status_json, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::carried_rekey_stages_submit::{
    StagedRotationContext, StagedRotationState, submit_staged_rotation_carrying_descendants,
};
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
    CODE_CARRIED_REKEY_STAGE_STALE, CarriedRekeyPorts, ContainerMutationContext,
    ContainerRotationPlan, VerifiedWriterProjection, plan_carried_descendant_rekeys,
};
use crate::test_support::TestRng;

const MID_LEAF_IDS: [&str; 2] = ["ctr-mid", "ctr-leaf"];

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
    ctx: &ContainerMutationContext<'_>,
) -> MidLeafFixture {
    let empty_keks = StringMap::new();
    let (mid, leaf) = make_mid_leaf_plans(rng, root_proj, ctx);
    let mid_v2 = make_rekey_plan(rng, &mid.writer_projection, ctx, &empty_keks);
    let primary_plan = make_rekey_plan(rng, root_proj, ctx, &empty_keks);
    MidLeafFixture {
        mid_proj: mid.writer_projection,
        mid_v2_proj: mid_v2.writer_projection,
        mid_v2_state: mid_v2.head.state,
        leaf_proj: leaf.writer_projection,
        leaf_state: leaf.head.state,
        primary_plan,
    }
}

fn mid_leaf_stage_status(stage_id: &str, staged: bool) -> Value {
    let (staged_ids, missing_ids): (&[&str], &[&str]) = if staged {
        (&MID_LEAF_IDS, &[])
    } else {
        (&[], &MID_LEAF_IDS)
    };
    make_stage_status_json(stage_id, &MID_LEAF_IDS, staged_ids, missing_ids)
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
            return json_resp(201, &mid_leaf_stage_status("stage-1", false));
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
            return json_resp(200, &mid_leaf_stage_status("stage-1", true));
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
            return json_resp(201, &mid_leaf_stage_status("stage-abort", false));
        }
        if req.method == HttpMethod::Put {
            return json_resp(200, &mid_leaf_stage_status("stage-abort", true));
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

struct StagedMidLeafHarness {
    env: ContainerTestDb,
    rng: SplitMixRng,
    bundle: ContainerCtxBundle,
    root_state: Value,
    fix: MidLeafFixture,
    expected_ids: Vec<String>,
    initial_served: BTreeMap<String, VerifiedWriterProjection>,
    initial_plans: Vec<ContainerRotationPlan>,
}

impl StagedMidLeafHarness {
    fn new(dir_prefix: &str, db_name: &str, db_seed: u8, actor_seed: u8, rng_seed: u64) -> Self {
        let mut env = ContainerTestDb::new(dir_prefix, db_name, db_seed, 8_000);
        let crypto = PureRustBulkCrypto;
        let mut actor_rng = TestRng(actor_seed);
        let mut rng = SplitMixRng(rng_seed);
        let alice = UserActor::new(&mut actor_rng, "org-1", "alice", "dev-a");
        let root = make_root_plan(&mut actor_rng, "org-1", "ctr-root", &alice);
        let bundle = ContainerCtxBundle::alice_only(alice);
        let ctx = bundle.ctx();
        let fix = build_mid_leaf_fixture(&mut rng, &root.writer_projection, &ctx);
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
        let mut query_client = authed_mock_client(&mut query_http, &env.clock);
        let initial_plans = plan_carried_descendant_rekeys(
            &mut CarriedRekeyPorts::new(
                &mut env.db,
                &mut query_client,
                &crypto,
                &mut rng,
                &mut env.held,
            ),
            &fix.primary_plan,
            &expected_ids,
            &ctx,
            &env.known_keks,
        )
        .unwrap();
        drop(query_client);
        Self {
            env,
            rng,
            bundle,
            root_state: root.head.state,
            fix,
            expected_ids,
            initial_served,
            initial_plans,
        }
    }

    fn submit<H: HttpPort>(
        &mut self,
        http: &mut H,
        served_by_id: BTreeMap<String, VerifiedWriterProjection>,
        carried_plans: Vec<ContainerRotationPlan>,
    ) -> Result<crate::sync::mutations::SubmittedContainerRotation, crate::sync::SyncError> {
        let crypto = PureRustBulkCrypto;
        let ctx = self.bundle.ctx();
        let staged_ctx = StagedRotationContext {
            endpoint_path: "/containers/ctr-root/rekey",
            primary_plan: &self.fix.primary_plan,
            expected_ids: &self.expected_ids,
            ctx: &ctx,
            base_known_keks: &self.env.known_keks,
        };
        let mut client = authed_mock_client(http, &self.env.clock);
        submit_staged_rotation_carrying_descendants(
            &mut CarriedRekeyPorts::new(
                &mut self.env.db,
                &mut client,
                &crypto,
                &mut self.rng,
                &mut self.env.held,
            ),
            &staged_ctx,
            StagedRotationState {
                served_by_id,
                carried_plans,
            },
        )
    }
}

#[test]
fn staged_rotation_resigns_cascading_stale_recovers_incomplete_and_abandons_on_abort() {
    let mut h = StagedMidLeafHarness::new(
        "ctr-stage-resign",
        "client.db",
        5,
        79,
        0x5e71_0079_feed_babe,
    );
    let uploaded_batches = Arc::new(Mutex::new(Vec::new()));
    let mut stage_http = make_resign_stage_http(
        h.root_state.clone(),
        h.fix.mid_v2_state.clone(),
        h.fix.mid_v2_proj.clone(),
        h.fix.leaf_state.clone(),
        Arc::clone(&uploaded_batches),
    );
    let served = h.initial_served.clone();
    let initial_plans = std::mem::take(&mut h.initial_plans);
    let submitted = h
        .submit(&mut stage_http, served.clone(), initial_plans)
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
    let err = h
        .submit(&mut abort_http, served, submitted.carried_plans)
        .unwrap_err();
    assert!(err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_EXPIRED));
    assert!(*abandoned.lock().unwrap());
}

#[test]
fn staged_rotation_abandons_stage_after_chunk_500_error() {
    let mut h = StagedMidLeafHarness::new(
        "ctr-stage-500",
        "client-500.db",
        6,
        83,
        0x5e71_0500_feed_babe,
    );
    let chunk_abandoned = Arc::new(Mutex::new(false));
    let mut chunk_500_http = DynamicMockHttp::new({
        let chunk_abandoned = Arc::clone(&chunk_abandoned);
        move |req| {
            if req.method == HttpMethod::Post
                && req.url.ends_with("/containers/carried-rekey-stages")
            {
                return json_resp(201, &mid_leaf_stage_status("stage-500", false));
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
    let served = std::mem::take(&mut h.initial_served);
    let plans = std::mem::take(&mut h.initial_plans);
    let chunk_err = h.submit(&mut chunk_500_http, served, plans).unwrap_err();
    assert!(chunk_err.is_http_status(500));
    assert!(
        *chunk_abandoned.lock().unwrap(),
        "chunk 500 must abandon stage-500"
    );
}
