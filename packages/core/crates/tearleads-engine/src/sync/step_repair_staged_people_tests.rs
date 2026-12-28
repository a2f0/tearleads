//! Tests proving optional (`NeededBy::People`) staged carried-rekey failures
//! caused by budget exhaustion or transient stage conflicts do not permanently
//! exclude the folder in `kept_folder_keys`, and that terminal auth errors skip
//! stage abandonment.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort};
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::share_container_to;
use crate::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use super::super::executor::DefaultSyncLaneExecutor;
use super::super::mutations::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED,
    CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED, ContainerShareRecipient,
    MAX_ROTATION_CONTAINER_REKEYS, rebase_container_writer_projection,
};
use super::super::people_with_newer_keys::SpentOnKeys;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::step_http::run_step_machine_blocking;
use super::super::step_repair::RepairDocumentAncestorsStep;
use super::super::step_repair_stale_tests::lane_of;
use super::{Trace, build_staged_promote_ack, handle_query_post, stage_json};

struct PeopleStagedFixture {
    world: World,
    rng: SplitMixRng,
    exec: DefaultSyncLaneExecutor,
    folder: Value,
    parent_id: String,
    child_ids: Vec<String>,
    child_projs: BTreeMap<String, Value>,
    child_states: BTreeMap<String, Value>,
}

fn build_people_staged_fixture(seed: u64, count: usize) -> PeopleStagedFixture {
    let world = World::up_to_date();
    let mut rng = SplitMixRng(seed);
    let carol_old = UserActor::new(&mut TestRng(21), "org-1", "carol", "dev-c1");
    let mut carol_new = UserActor::new(&mut TestRng(22), "org-1", "carol", "dev-c2");
    carol_new.target.user_key_epoch = 2;
    carol_new.target.user_device_state_hash = "22".repeat(32);
    let recipient = ContainerShareRecipient::User {
        target: &carol_old.target,
        access_level: "read",
    };
    let (folder, _) = share_container_to(
        &mut rng,
        &world.child_current,
        &world.alice,
        &recipient,
        NOW,
    );
    let path = folder["path"].as_array().unwrap();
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
        let rebased = rebase_container_writer_projection(&child, &folder).unwrap();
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
    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.alice.target.clone());
    exec.register_user_target(carol_new.target.clone());
    let history = super::super::executor_chains::TrustedUserChainHistory {
        user_id: "carol".to_owned(),
        root_signing_key_fingerprint: carol_new.target.user_device_state_hash.clone(),
        root_signing_public_key: Vec::new(),
        state_hashes_by_version: vec![
            (1, carol_old.target.user_device_state_hash.clone()),
            (2, carol_new.target.user_device_state_hash.clone()),
        ],
        devices: Vec::new(),
        head_version: 2,
    };
    let _ = exec
        .trusted_chain_histories
        .insert("carol".to_owned(), history);
    assert!(
        !exec.folder_keys_owed_to_people(&folder).is_empty(),
        "fixture must make ctr-child owed to carol's newer key"
    );
    PeopleStagedFixture {
        world,
        rng,
        exec,
        folder,
        parent_id,
        child_ids,
        child_projs,
        child_states,
    }
}

#[derive(Clone, Copy)]
enum Fault {
    None,
    StageLimitOnCreate,
    StageExpiredOnChunk1,
    StaleOnChunk1,
    UnauthorizedOnChunk2,
}

fn make_people_http(
    fx: &PeopleStagedFixture,
    fault: Fault,
    trace: Arc<Mutex<Trace>>,
) -> impl HttpPort + use<> {
    let child_ids = fx.child_ids.clone();
    let child_projs = fx.child_projs.clone();
    let child_states = fx.child_states.clone();
    let parent_id = fx.parent_id.clone();
    let current = Arc::new(Mutex::new(fx.folder.clone()));
    let staged_reqs: Arc<Mutex<BTreeMap<String, Value>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let chunk_calls = Arc::new(Mutex::new(0_usize));
    DynamicMockHttp::new(move |req| {
        let body: Value = if req.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&req.body).unwrap()
        };
        if req.method == HttpMethod::Delete && req.url.contains("/containers/carried-rekey-stages/")
        {
            let sid = req.url.rsplit('/').next().unwrap().to_owned();
            trace.lock().unwrap().deleted_stages.push(sid);
            return json_resp(204, &Value::Null);
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            return handle_query_post(&body, &current, &child_projs, &trace);
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            if matches!(fault, Fault::StageLimitOnCreate) {
                return status_resp(
                    409,
                    &json!({
                        "code": CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED,
                        "error": "active stage quota reached"
                    }),
                );
            }
            trace
                .lock()
                .unwrap()
                .events
                .push("create:stage-1".to_owned());
            return json_resp(201, &stage_json("stage-1", &child_ids, &[], &[]));
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/chunks") {
            let mut calls = chunk_calls.lock().unwrap();
            *calls += 1;
            if matches!(fault, Fault::StageExpiredOnChunk1) && *calls == 1 {
                return status_resp(
                    409,
                    &json!({
                        "code": CODE_CARRIED_REKEY_STAGE_EXPIRED,
                        "error": "stage expired"
                    }),
                );
            }
            if matches!(fault, Fault::UnauthorizedOnChunk2) && *calls == 2 {
                return status_resp(401, &json!({ "error": "session expired" }));
            }
            let entries = body["entries"].as_array().unwrap();
            let mut store = staged_reqs.lock().unwrap();
            for entry in entries {
                let cid = entry["containerId"].as_str().unwrap().to_owned();
                let _ = store.insert(cid, entry["request"].clone());
            }
            let staged_ids: Vec<String> = store.keys().cloned().collect();
            let stale_ids = if matches!(fault, Fault::StaleOnChunk1) && *calls == 1 {
                vec![child_ids[0].clone()]
            } else {
                Vec::new()
            };
            return json_resp(
                200,
                &stage_json("stage-1", &child_ids, &staged_ids, &stale_ids),
            );
        }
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
        trace.lock().unwrap().events.push("promote:ok".to_owned());
        let ack = build_staged_promote_ack(
            &body,
            &current,
            &parent_id,
            &child_ids,
            &child_states,
            &staged_reqs,
        );
        json_resp(200, &ack)
    })
}

fn run_people_step(
    fx: &mut PeopleStagedFixture,
    fault: Fault,
    keys_can_wait: bool,
    initial_requests_spent: usize,
) -> (Result<Value, super::super::SyncError>, Trace) {
    let trace = Arc::new(Mutex::new(Trace::default()));
    let mut http = make_people_http(fx, fault, Arc::clone(&trace));
    let clock = FixedClock(3_000);
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-child".to_owned(), fx.folder.clone());
    step.keys_can_wait = keys_can_wait;
    step.spent = SpentOnKeys::default().with_at_least_requests(initial_requests_spent);
    let mut warmed = StringSet::new();
    let res = run_step_machine_blocking(
        &mut fx.exec,
        &mut fx.world.db,
        &mut authed_mock_client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut fx.rng,
        &mut HeldProjectionCitations::default(),
        NOW,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    );
    let snapshot = std::mem::take(&mut *trace.lock().unwrap());
    (res, snapshot)
}

#[test]
fn optional_budget_exhaustion_does_not_permanently_exclude_folder() {
    let mut fx = build_people_staged_fixture(0x57A6_1001, MAX_ROTATION_CONTAINER_REKEYS + 1);
    // 10 optional requests left: enough to send the initial rekey POST, but
    // 257 carried descendants require 16 steps (> 9 remaining after POST).
    let (first, first_trace) = run_people_step(&mut fx, Fault::None, true, 40);
    assert!(first.is_ok(), "{first:?}");
    assert!(
        first_trace
            .events
            .contains(&"rekey:409-descendants".to_owned()),
        "must reach handle_rekey_post 409 budget check: {:?}",
        first_trace.events
    );
    assert_eq!(first_trace.query_batches, Vec::<usize>::new());
    assert!(
        !fx.exec.folder_keys_owed_to_people(&fx.folder).is_empty(),
        "budget exhaustion must not permanently record ctr-child in kept_folder_keys"
    );

    // A later repair with keys_can_wait == false must still rekey ctr-child.
    let (second, second_trace) = run_people_step(&mut fx, Fault::None, false, 0);
    assert!(second.is_ok(), "{second:?}");
    assert!(
        second_trace.events.contains(&"promote:ok".to_owned()),
        "follow-up repair must rekey ctr-child: {:?}",
        second_trace.events
    );
}

#[test]
fn temporary_stage_conflicts_do_not_permanently_exclude_folder() {
    for (label, fault, initial_spent, expect_delete) in [
        ("quota_limit", Fault::StageLimitOnCreate, 0, false),
        ("stage_expired", Fault::StageExpiredOnChunk1, 0, true),
        ("stale_without_retry_budget", Fault::StaleOnChunk1, 25, true),
    ] {
        let mut fx = build_people_staged_fixture(0x57A6_2002, MAX_ROTATION_CONTAINER_REKEYS + 1);
        let (first, first_trace) = run_people_step(&mut fx, fault, true, initial_spent);
        assert!(first.is_ok(), "{label}: {first:?}");
        if expect_delete {
            assert!(
                first_trace.events.contains(&"create:stage-1".to_owned()),
                "{label}: must have opened stage-1"
            );
            assert_eq!(first_trace.deleted_stages, vec!["stage-1"], "{label}");
        }
        assert!(
            !fx.exec.folder_keys_owed_to_people(&fx.folder).is_empty(),
            "{label}: temporary stage conflict must not permanently exclude ctr-child"
        );

        let (second, second_trace) = run_people_step(&mut fx, Fault::None, false, 0);
        assert!(second.is_ok(), "{label}: {second:?}");
        assert!(
            second_trace.events.contains(&"promote:ok".to_owned()),
            "{label}: follow-up repair must rekey ctr-child"
        );
    }
}

#[test]
fn step_repair_skips_stage_abandon_on_401_unauthorized() {
    let mut fx = build_people_staged_fixture(0x57A6_3003, MAX_ROTATION_CONTAINER_REKEYS + 1);
    let (_res, trace) = run_people_step(&mut fx, Fault::UnauthorizedOnChunk2, false, 0);
    assert!(
        trace.events.contains(&"create:stage-1".to_owned()),
        "must have opened stage-1 before 401 on chunk 2"
    );
    assert_eq!(
        trace.deleted_stages,
        Vec::<String>::new(),
        "401 unauthorized must skip stage DELETE abandonment"
    );
}
