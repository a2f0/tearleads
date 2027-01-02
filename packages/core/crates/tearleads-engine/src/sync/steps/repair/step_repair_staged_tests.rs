//! Tests for staged carried-rekey upload, multi-page descendant projection
//! fetching, bounded stale-chunk retries, and stage abandonment on refusals in
//! [`crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse};
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, ack_from_mutation_request, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::FixedClock;

use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED,
    CODE_CARRIED_REKEY_STAGE_NOT_FOUND, CODE_CARRIED_REKEY_STAGE_STALE,
    CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED, MAX_ROTATION_CONTAINER_REKEYS, SyncLanePorts,
    rebase_container_writer_projection,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::trust::recite_test_fixtures::apply_rekey_ack;

struct StagedRepairTree {
    world: World,
    rng: SplitMixRng,
    stale: Value,
    child_ids: Vec<String>,
    child_projs: BTreeMap<String, Value>,
    child_states: BTreeMap<String, Value>,
    parent_id: String,
}

fn build_staged_repair_tree_from(
    world: World,
    mut rng: SplitMixRng,
    stale: Value,
    count: usize,
) -> StagedRepairTree {
    let path = stale["path"].as_array().unwrap();
    let parent_id = path[path.len() - 2]["state"]["containerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut child_ids = Vec::with_capacity(count);
    let mut child_projs = BTreeMap::new();
    let mut child_states = BTreeMap::new();
    for i in 0..count {
        let cid = format!("ctr-d-{i:03}");
        let child = folder_in(&mut rng, &world.child_current, &cid, &world.alice);
        let rebased = rebase_container_writer_projection(&child, &stale).unwrap();
        let leaf_state = rebased["path"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .get("state")
            .unwrap()
            .clone();
        let _ = child_projs.insert(cid.clone(), rebased);
        let _ = child_states.insert(cid.clone(), leaf_state);
        child_ids.push(cid);
    }
    StagedRepairTree {
        world,
        rng,
        stale,
        child_ids,
        child_projs,
        child_states,
        parent_id,
    }
}

fn build_staged_repair_tree(seed: u64, count: usize) -> StagedRepairTree {
    let world = World::up_to_date();
    let stale = world.behind_its_parent(&world.child_current);
    build_staged_repair_tree_from(world, SplitMixRng(seed), stale, count)
}

fn stage_json(stage_id: &str, expected: &[String], staged: &[String], stale: &[String]) -> Value {
    let missing: Vec<&String> = expected.iter().filter(|id| !staged.contains(id)).collect();
    json!({
        "stageId": stage_id,
        "expectedContainerIds": expected,
        "stagedContainerIds": staged,
        "missingContainerIds": missing,
        "staleContainerIds": stale,
        "expiresAt": "2026-12-28T20:15:00.000Z"
    })
}

#[derive(Default)]
struct Trace {
    query_batches: Vec<usize>,
    chunk_sizes: Vec<usize>,
    deleted_stages: Vec<String>,
    events: Vec<String>,
}

#[derive(Clone, Copy)]
enum Mode {
    Succeed,
    FailChunk2With500,
    StaleOnFirstStageChunk1,
    PromoteStaleUserKeyOnce,
    PromoteStageStaleOnce,
    StageLimitOnCreate,
    StageExpiredOnChunk1,
    StageNotFound404OnChunk1,
    UnauthorizedOnChunk2,
}

fn build_staged_promote_ack(
    body: &Value,
    current_child: &Arc<Mutex<Value>>,
    parent_id: &str,
    child_ids: &[String],
    child_states: &BTreeMap<String, Value>,
    staged_reqs: &Arc<Mutex<BTreeMap<String, Value>>>,
) -> Value {
    let store = staged_reqs.lock().unwrap();
    let mut ack = apply_rekey_ack(&mut current_child.lock().unwrap(), parent_id, body);
    let carried_acks: Vec<Value> = child_ids
        .iter()
        .map(|cid| {
            ack_from_mutation_request(
                &store[cid],
                Some(&child_states[cid]),
                None,
                Some("ctr-child"),
                None,
            )
        })
        .collect();
    ack["containerRekeys"] = Value::Array(carried_acks);
    ack
}

fn handle_stage_chunk_put(
    body: &Value,
    mode: Mode,
    child_ids: &[String],
    stage_seq: usize,
    chunk_calls: &Arc<Mutex<usize>>,
    staged_reqs: &Arc<Mutex<BTreeMap<String, Value>>>,
    trace: &Arc<Mutex<Trace>>,
) -> tearleads_client::ports::HttpResponse {
    let mut calls = chunk_calls.lock().unwrap();
    *calls += 1;
    let entries = body["entries"].as_array().unwrap();
    trace.lock().unwrap().chunk_sizes.push(entries.len());
    if matches!(mode, Mode::StageExpiredOnChunk1) && *calls == 1 {
        return status_resp(
            409,
            &json!({ "code": CODE_CARRIED_REKEY_STAGE_EXPIRED, "error": "stage expired" }),
        );
    }
    if matches!(mode, Mode::StageNotFound404OnChunk1) && *calls == 1 {
        return status_resp(
            404,
            &json!({ "code": CODE_CARRIED_REKEY_STAGE_NOT_FOUND, "error": "stage swept" }),
        );
    }
    if matches!(mode, Mode::FailChunk2With500) && *calls == 2 {
        return status_resp(500, &json!({ "error": "chunk boom" }));
    }
    if matches!(mode, Mode::UnauthorizedOnChunk2) && *calls == 2 {
        return status_resp(401, &json!({ "error": "session expired" }));
    }
    let mut store = staged_reqs.lock().unwrap();
    for entry in entries {
        let cid = entry["containerId"].as_str().unwrap().to_owned();
        let _ = store.insert(cid, entry["request"].clone());
    }
    let sid = format!("stage-{stage_seq}");
    let staged_ids: Vec<String> = store.keys().cloned().collect();
    let stale_ids =
        if matches!(mode, Mode::StaleOnFirstStageChunk1) && stage_seq == 1 && *calls == 1 {
            vec![child_ids[0].clone()]
        } else {
            Vec::new()
        };
    json_resp(200, &stage_json(&sid, child_ids, &staged_ids, &stale_ids))
}

fn handle_query_post(
    body: &Value,
    current_child: &Arc<Mutex<Value>>,
    child_projs: &BTreeMap<String, Value>,
    trace: &Arc<Mutex<Trace>>,
) -> tearleads_client::ports::HttpResponse {
    let ids: Vec<String> = body["containerIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    if ids.len() == 1 && ids[0] == "ctr-child" {
        trace.lock().unwrap().events.push("fetch:level".to_owned());
        return encode_container_query_response(&[&current_child.lock().unwrap().clone()]);
    }
    trace.lock().unwrap().query_batches.push(ids.len());
    let projs: Vec<&Value> = ids.iter().map(|id| &child_projs[id]).collect();
    encode_container_query_response(&projs)
}

fn handle_promote_conflict_injection(
    mode: Mode,
    child_ids: &[String],
    injected: &Arc<Mutex<bool>>,
    trace: &Arc<Mutex<Trace>>,
) -> Option<HttpResponse> {
    if !matches!(
        mode,
        Mode::PromoteStaleUserKeyOnce | Mode::PromoteStageStaleOnce
    ) {
        return None;
    }
    let mut did = injected.lock().unwrap();
    if *did {
        return None;
    }
    *did = true;
    if matches!(mode, Mode::PromoteStageStaleOnce) {
        trace
            .lock()
            .unwrap()
            .events
            .push("promote:409-stage-stale".to_owned());
        return Some(status_resp(
            409,
            &json!({
                "code": CODE_CARRIED_REKEY_STAGE_STALE,
                "error": "stale stage",
                "staleContainerIds": [child_ids[0]]
            }),
        ));
    }
    trace
        .lock()
        .unwrap()
        .events
        .push("promote:409-user-stale".to_owned());
    Some(status_resp(
        409,
        &json!({
            "code": "user_key_epoch_stale",
            "error": "stale user key",
            "userIds": ["alice"]
        }),
    ))
}

fn json_body(req: &HttpRequest) -> Value {
    if req.body.is_empty() {
        return Value::Null;
    }
    serde_json::from_slice(&req.body).unwrap()
}

/// The stage that `req` gives up.
fn abandoned_stage(req: &HttpRequest) -> Option<String> {
    let (_, stage) = req.url.split_once("/containers/carried-rekey-stages/")?;
    (req.method == HttpMethod::Delete).then(|| stage.to_owned())
}

/// Repairs the folder of `tree` with `step`, against a server that behaves as in `mode`.
fn run_staged_repair(
    exec: &mut DefaultSyncLaneExecutor,
    tree: &mut StagedRepairTree,
    mode: Mode,
    mut step: RepairDocumentAncestorsStep,
) -> (Result<Value, crate::sync::SyncError>, Trace) {
    let trace = Arc::new(Mutex::new(Trace::default()));
    let mut http = make_repair_http(tree, mode, Arc::clone(&trace));
    let mut warmed = StringSet::new();
    let res = run_step_machine_blocking(
        exec,
        &mut SyncLanePorts::new(
            &mut tree.world.db,
            &mut authed_mock_client(&mut http, &FixedClock(3_000)),
            &PureRustBulkCrypto,
            &mut tree.rng,
            &mut HeldProjectionCitations::default(),
        ),
        NOW,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    );
    let snapshot = std::mem::take(&mut *trace.lock().unwrap());
    (res, snapshot)
}

fn make_repair_http(
    tree: &StagedRepairTree,
    mode: Mode,
    trace: Arc<Mutex<Trace>>,
) -> impl HttpPort + use<> {
    let child_ids = tree.child_ids.clone();
    let child_projs = tree.child_projs.clone();
    let child_states = tree.child_states.clone();
    let parent_id = tree.parent_id.clone();
    let current_child = Arc::new(Mutex::new(tree.stale.clone()));
    let staged_reqs: Arc<Mutex<BTreeMap<String, Value>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let stage_seq = Arc::new(Mutex::new(0_usize));
    let chunk_calls = Arc::new(Mutex::new(0_usize));
    let injected = Arc::new(Mutex::new(false));
    DynamicMockHttp::new(move |req| {
        let body = json_body(req);
        if let Some(sid) = abandoned_stage(req) {
            let mut t = trace.lock().unwrap();
            t.deleted_stages.push(sid.clone());
            t.events.push(format!("delete:{sid}"));
            return json_resp(204, &Value::Null);
        }
        if req.url.contains("/auth/device-states/") || req.url.contains("/auth/user-identity/") {
            trace.lock().unwrap().events.push("refresh:user".to_owned());
            return status_resp(500, &json!({ "error": "stop-after-refresh" }));
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            return handle_query_post(&body, &current_child, &child_projs, &trace);
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            if matches!(mode, Mode::StageLimitOnCreate) {
                return status_resp(
                    409,
                    &json!({
                        "code": CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED,
                        "error": "active stage quota reached"
                    }),
                );
            }
            let mut seq = stage_seq.lock().unwrap();
            *seq += 1;
            let sid = format!("stage-{seq}");
            staged_reqs.lock().unwrap().clear();
            *chunk_calls.lock().unwrap() = 0;
            trace.lock().unwrap().events.push(format!("create:{sid}"));
            return json_resp(201, &stage_json(&sid, &child_ids, &[], &[]));
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/chunks") {
            let seq = *stage_seq.lock().unwrap();
            return handle_stage_chunk_put(
                &body,
                mode,
                &child_ids,
                seq,
                &chunk_calls,
                &staged_reqs,
                &trace,
            );
        }
        assert!(
            req.url.ends_with("/containers/ctr-child/rekey"),
            "unexpected request: {:?} {}",
            req.method,
            req.url
        );
        if body.get("carriedRekeyStageId").is_none() {
            trace
                .lock()
                .unwrap()
                .events
                .push("rekey:409-descendants".to_owned());
            return status_resp(
                409,
                &json!({
                    "code": CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
                    "error": "descendants required",
                    "requiredContainerIds": child_ids
                }),
            );
        }
        assert!(body.get("containerRekeys").is_none());
        if let Some(resp) = handle_promote_conflict_injection(mode, &child_ids, &injected, &trace) {
            return resp;
        }
        trace.lock().unwrap().events.push("promote:ok".to_owned());
        let ack = build_staged_promote_ack(
            &body,
            &current_child,
            &parent_id,
            &child_ids,
            &child_states,
            &staged_reqs,
        );
        json_resp(200, &ack)
    })
}

fn run_repair_with_mode(mode: Mode) -> (Result<Value, crate::sync::SyncError>, Trace) {
    let count = MAX_ROTATION_CONTAINER_REKEYS + 1;
    let mut tree = build_staged_repair_tree(0x57A6_0001, count);
    let mut exec = lane_of(&tree.world.alice);
    exec.register_user_target(tree.world.alice.target.clone());
    let step = RepairDocumentAncestorsStep::of_folder("ctr-child".to_owned(), tree.stale.clone());
    run_staged_repair(&mut exec, &mut tree, mode, step)
}

#[test]
fn step_repair_stages_257_carried_descendants_across_paged_queries_and_chunks() {
    let (res, trace) = run_repair_with_mode(Mode::Succeed);
    assert!(res.is_ok(), "{res:?}");
    assert_eq!(trace.query_batches, vec![32, 32, 32, 32, 32, 32, 32, 32, 1]);
    assert_eq!(trace.chunk_sizes, vec![64, 64, 64, 64, 1]);
    assert_eq!(trace.deleted_stages, Vec::<String>::new());
}

#[test]
fn step_repair_abandons_stage_on_chunk_failure_and_retries_bounded_on_stale_chunk() {
    let (err_res, err_trace) = run_repair_with_mode(Mode::FailChunk2With500);
    assert!(err_res.is_err());
    assert_eq!(err_trace.deleted_stages, vec!["stage-1"]);

    let (ok_res, retry_trace) = run_repair_with_mode(Mode::StaleOnFirstStageChunk1);
    assert!(ok_res.is_ok(), "{ok_res:?}");
    // Stage 1 stops immediately after chunk 1 reports stale, deletes stage-1,
    // refetches ctr-child, and completes on stage-2 across all 5 chunks.
    assert_eq!(retry_trace.deleted_stages, vec!["stage-1"]);
    assert_eq!(retry_trace.chunk_sizes, vec![64, 64, 64, 64, 64, 1]);
    assert!(retry_trace.events.contains(&"create:stage-2".to_owned()));
}

#[test]
fn step_repair_abandons_stage_before_refreshing_stale_cited_policy() {
    let (res, trace) = run_repair_with_mode(Mode::PromoteStaleUserKeyOnce);
    assert!(res.is_err());
    assert_eq!(
        trace.deleted_stages,
        vec!["stage-1"],
        "stage-1 must be abandoned on 409 user_key_epoch_stale before refreshing recipient keys: {:?}",
        trace.events
    );
    let delete_pos = trace
        .events
        .iter()
        .position(|e| e == "delete:stage-1")
        .unwrap();
    let refresh_pos = trace
        .events
        .iter()
        .position(|e| e == "refresh:user")
        .unwrap();
    assert!(delete_pos < refresh_pos, "{:?}", trace.events);

    // Promote-time 409 carried_rekey_stage_stale abandons stage-1, refetches
    // ctr-child, opens stage-2, and completes cleanly.
    let (ok_res, stale_trace) = run_repair_with_mode(Mode::PromoteStageStaleOnce);
    assert!(ok_res.is_ok(), "{ok_res:?}");
    assert_eq!(stale_trace.deleted_stages, vec!["stage-1"]);
    assert!(stale_trace.events.contains(&"create:stage-2".to_owned()));
}

#[path = "step_repair_staged_people_tests.rs"]
mod people_tests;
#[path = "step_repair_staged_policy_advance_tests.rs"]
mod policy_advance_tests;
