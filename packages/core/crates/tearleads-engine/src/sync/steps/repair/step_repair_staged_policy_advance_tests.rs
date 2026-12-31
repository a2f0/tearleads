//! Tests proving staged carried-rekey recovery when a cited group policy
//! advances while the staged child container's own manifest head stays
//! unchanged (covering both `MutationPorts::retry_with_current` and
//! `RepairDocumentAncestorsStep`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, ack_from_mutation_request, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;

use super::stage_json;
use crate::sync::mutations::carried_rekey_stages_submit::{
    StagedRotationContext, StagedRotationState, submit_staged_rotation_carrying_descendants,
};
use crate::sync::mutations::carried_rekeys::{
    CarriedRekeyPorts, ServedDescendantRekeyInput, plan_served_descendant_rekeys_verified,
};
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
    ContainerShareRecipient, MAX_ROTATION_CONTAINER_REKEYS, build_container_rekey_plan,
    rebase_container_writer_projection,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Team, cited_version, policy_answer,
};
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::trust::recite_test_fixtures::apply_rekey_ack;

#[derive(Default)]
struct PolicyAdvanceTrace {
    stage_seq: usize,
    deleted_stages: Vec<String>,
    policy_fetches: usize,
}

fn leaf_state(proj: &Value) -> Value {
    proj["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .get("state")
        .unwrap()
        .clone()
}

fn make_rotation_policy_advance_http(
    child_proj: Value,
    root_state: Value,
    child_leaf_state: Value,
    after_version: u64,
    after_policies: StringMap<Value>,
    trace: Arc<Mutex<PolicyAdvanceTrace>>,
) -> impl HttpPort {
    let staged_child: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    DynamicMockHttp::new(move |req| {
        if let Some(resp) = policy_answer(&after_policies, req) {
            if req.url.contains(TEAM) {
                trace.lock().unwrap().policy_fetches += 1;
            }
            return resp;
        }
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
            return encode_container_query_response(&[&child_proj]);
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            let mut t = trace.lock().unwrap();
            t.stage_seq += 1;
            let sid = format!("stage-{}", t.stage_seq);
            return json_resp(201, &stage_json(&sid, &["ctr-leaf".to_owned()], &[], &[]));
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/chunks") {
            let seq = trace.lock().unwrap().stage_seq;
            let entry_req = body["entries"][0]["request"].clone();
            let stale = if cited_version(&entry_req) == Some(after_version) {
                Vec::new()
            } else {
                vec!["ctr-leaf".to_owned()]
            };
            *staged_child.lock().unwrap() = Some(entry_req);
            return json_resp(
                200,
                &stage_json(
                    &format!("stage-{seq}"),
                    &["ctr-leaf".to_owned()],
                    &["ctr-leaf".to_owned()],
                    &stale,
                ),
            );
        }
        assert!(req.url.ends_with("/containers/ctr-root/rekey"));
        let mut primary_ack = ack_from_mutation_request(&body, Some(&root_state), None, None, None);
        let child_req = staged_child.lock().unwrap().clone().unwrap();
        assert_eq!(cited_version(&child_req), Some(after_version));
        let child_ack = ack_from_mutation_request(
            &child_req,
            Some(&child_leaf_state),
            None,
            Some("ctr-root"),
            None,
        );
        primary_ack["containerRekeys"] = Value::Array(vec![child_ack]);
        json_resp(200, &primary_ack)
    })
}

#[test]
fn staged_rotation_refreshes_advanced_group_policy_when_child_head_unchanged() {
    let mut team = Team::new();
    let mut rng = SplitMixRng(0x57A6_4101);
    let root_proj = team.folder_shared_with(BEFORE, "ctr-root").current;
    let raw_child = folder_in(&mut rng, &root_proj, "ctr-leaf", &team.alice);
    let team_before = ContainerShareRecipient::Group {
        policy: &team.states[BEFORE],
        access_level: "write",
    };
    let (child_proj, _) =
        share_container_to(&mut rng, &raw_child, &team.alice, &team_before, SIGNED_AT);
    let after_version = team.states[AFTER].version;
    let trace = Arc::new(Mutex::new(PolicyAdvanceTrace::default()));
    let mut http = make_rotation_policy_advance_http(
        child_proj.clone(),
        leaf_state(&root_proj),
        leaf_state(&child_proj),
        after_version,
        team.served[AFTER].clone(),
        Arc::clone(&trace),
    );
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut held = HeldProjectionCitations::default();
    let crypto = PureRustBulkCrypto;
    let mut ports = MutationPorts {
        exec: &mut team.lane,
        storage: &mut team.here.storage,
        client: &mut client,
        crypto: &crypto,
        rng: &mut rng,
        held: &mut held,
    };
    let submitted = ports
        .retry_with_current_in(Some(ORG), SIGNED_AT, |ports| {
            let author = ports.exec.author_for_organization(ORG);
            let expected_ids = vec!["ctr-leaf".to_owned()];
            let served = BTreeMap::from([("ctr-leaf".to_owned(), child_proj.clone())]);
            let (primary_plan, carried_plans, verified_served) = ports
                .exec
                .with_org_mutation_context(&author, SIGNED_AT, |ctx, known_keks| {
                    let checkpoints = ctx.load_checkpoints(ports.storage)?;
                    let input = ctx.rotation_input(
                        crate::sync::mutations::ContainerProjectionWire::from_wire(&root_proj),
                        None,
                        &checkpoints,
                        known_keks,
                    );
                    let primary = build_container_rekey_plan(ports.crypto, ports.rng, &input)?;
                    let (carried, verified) = plan_served_descendant_rekeys_verified(
                        ports.storage,
                        ports.crypto,
                        ports.rng,
                        &ServedDescendantRekeyInput {
                            primary_plan: &primary,
                            unique_ids: &expected_ids,
                            served_by_id: &served,
                            ctx,
                            base_known_keks: known_keks,
                        },
                    )?;
                    Ok((primary, carried, verified))
                })?;
            let known_keks = ports.exec.known_container_keks().clone();
            ports
                .exec
                .with_org_mutation_context(&author, SIGNED_AT, |ctx, _| {
                    let mut rekey_ports = CarriedRekeyPorts::new(
                        ports.storage,
                        ports.client,
                        ports.crypto,
                        ports.rng,
                        ports.held,
                    );
                    submit_staged_rotation_carrying_descendants(
                        &mut rekey_ports,
                        &StagedRotationContext {
                            endpoint_path: "/containers/ctr-root/rekey",
                            primary_plan: &primary_plan,
                            expected_ids: &expected_ids,
                            ctx,
                            base_known_keks: &known_keks,
                        },
                        StagedRotationState {
                            served_by_id: verified_served,
                            carried_plans,
                        },
                    )
                })
        })
        .unwrap();

    assert_eq!(submitted.ack.carried_rekeys.len(), 1);
    let t = trace.lock().unwrap();
    assert_eq!(t.stage_seq, 2);
    assert_eq!(t.deleted_stages, vec!["stage-1"]);
    assert!(t.policy_fetches >= 1);
    assert_eq!(
        cited_version(&submitted.carried_plans[0].request),
        Some(after_version)
    );
}

struct StepPolicyAdvanceTree {
    stale_parent: Value,
    parent_id: String,
    child_ids: Vec<String>,
    child_projs: BTreeMap<String, Value>,
    child_states: BTreeMap<String, Value>,
}

fn build_step_policy_advance_tree(team: &Team, rng: &mut SplitMixRng) -> StepPolicyAdvanceTree {
    let parent_folder = team.folder_shared_with(BEFORE, "ctr-parent");
    let stale_parent = parent_folder.needs_key;
    let parent_id = stale_parent["path"][0]["state"]["containerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let team_before = ContainerShareRecipient::Group {
        policy: &team.states[BEFORE],
        access_level: "write",
    };
    let count = MAX_ROTATION_CONTAINER_REKEYS + 1;
    let mut child_ids = Vec::with_capacity(count);
    let mut child_projs = BTreeMap::new();
    let mut child_states = BTreeMap::new();
    for i in 0..count {
        let cid = format!("ctr-d-{i:03}");
        let raw = folder_in(rng, &parent_folder.current, &cid, &team.alice);
        let shared = if i == 0 {
            share_container_to(rng, &raw, &team.alice, &team_before, SIGNED_AT).0
        } else {
            raw
        };
        let rebased = rebase_container_writer_projection(&shared, &stale_parent).unwrap();
        let _ = child_states.insert(cid.clone(), leaf_state(&rebased));
        let _ = child_projs.insert(cid.clone(), rebased);
        child_ids.push(cid);
    }
    StepPolicyAdvanceTree {
        stale_parent,
        parent_id,
        child_ids,
        child_projs,
        child_states,
    }
}

fn build_step_policy_promote_ack(
    tree: &StepPolicyAdvanceTree,
    current_parent: &Arc<Mutex<Value>>,
    body: &Value,
    store: &BTreeMap<String, Value>,
) -> Value {
    let mut ack = apply_rekey_ack(&mut current_parent.lock().unwrap(), &tree.parent_id, body);
    let carried_acks: Vec<Value> = tree
        .child_ids
        .iter()
        .map(|cid| {
            ack_from_mutation_request(
                &store[cid],
                Some(&tree.child_states[cid]),
                None,
                Some("ctr-parent"),
                None,
            )
        })
        .collect();
    ack["containerRekeys"] = Value::Array(carried_acks);
    ack
}

fn make_step_policy_advance_http(
    tree: StepPolicyAdvanceTree,
    after_version: u64,
    after_policies: StringMap<Value>,
    staged_reqs: Arc<Mutex<BTreeMap<String, Value>>>,
    trace: Arc<Mutex<PolicyAdvanceTrace>>,
) -> impl HttpPort {
    let current_parent = Arc::new(Mutex::new(tree.stale_parent.clone()));
    DynamicMockHttp::new(move |req| {
        if let Some(resp) = policy_answer(&after_policies, req) {
            if req.url.contains(TEAM) {
                trace.lock().unwrap().policy_fetches += 1;
            }
            return resp;
        }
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
            let ids: Vec<String> = body["containerIds"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
            if ids.len() == 1 && ids[0] == "ctr-parent" {
                return encode_container_query_response(&[&current_parent.lock().unwrap().clone()]);
            }
            let projs: Vec<&Value> = ids.iter().map(|id| &tree.child_projs[id]).collect();
            return encode_container_query_response(&projs);
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            let mut t = trace.lock().unwrap();
            t.stage_seq += 1;
            staged_reqs.lock().unwrap().clear();
            return json_resp(
                201,
                &stage_json(&format!("stage-{}", t.stage_seq), &tree.child_ids, &[], &[]),
            );
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/chunks") {
            let seq = trace.lock().unwrap().stage_seq;
            let mut store = staged_reqs.lock().unwrap();
            for entry in body["entries"].as_array().unwrap() {
                let cid = entry["containerId"].as_str().unwrap().to_owned();
                let _ = store.insert(cid, entry["request"].clone());
            }
            let staged_ids: Vec<String> = store.keys().cloned().collect();
            let stale = store
                .get("ctr-d-000")
                .filter(|r| cited_version(r) != Some(after_version))
                .map_or_else(Vec::new, |_| vec!["ctr-d-000".to_owned()]);
            return json_resp(
                200,
                &stage_json(
                    &format!("stage-{seq}"),
                    &tree.child_ids,
                    &staged_ids,
                    &stale,
                ),
            );
        }
        assert!(req.url.ends_with("/containers/ctr-parent/rekey"));
        if body.get("carriedRekeyStageId").is_none() {
            return status_resp(
                409,
                &json!({
                    "code": CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
                    "error": "descendants required",
                    "requiredContainerIds": tree.child_ids
                }),
            );
        }
        let store = staged_reqs.lock().unwrap();
        if cited_version(&store["ctr-d-000"]) != Some(after_version) {
            return status_resp(
                409,
                &json!({
                    "code": CODE_CARRIED_REKEY_STAGE_STALE,
                    "error": "stale group policy on child",
                    "staleContainerIds": ["ctr-d-000"]
                }),
            );
        }
        json_resp(
            200,
            &build_step_policy_promote_ack(&tree, &current_parent, &body, &store),
        )
    })
}

#[test]
fn step_repair_refreshes_advanced_group_policy_when_staged_child_head_unchanged() {
    let mut team = Team::new();
    let mut rng = SplitMixRng(0x57A6_4202);
    let tree = build_step_policy_advance_tree(&team, &mut rng);
    let stale_parent = tree.stale_parent.clone();
    let after_version = team.states[AFTER].version;
    let staged_reqs: Arc<Mutex<BTreeMap<String, Value>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let trace = Arc::new(Mutex::new(PolicyAdvanceTrace::default()));
    let mut http = make_step_policy_advance_http(
        tree,
        after_version,
        team.served[AFTER].clone(),
        Arc::clone(&staged_reqs),
        Arc::clone(&trace),
    );
    let mut step = RepairDocumentAncestorsStep::of_folder("ctr-parent".to_owned(), stale_parent);
    let mut warmed = StringSet::new();
    let res = run_step_machine_blocking(
        &mut team.lane,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut team.here.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &PureRustBulkCrypto,
            &mut rng,
            &mut HeldProjectionCitations::default(),
        ),
        SIGNED_AT,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    );
    assert!(res.is_ok(), "{res:?}");
    let t = trace.lock().unwrap();
    assert_eq!(t.stage_seq, 2);
    assert_eq!(t.deleted_stages, vec!["stage-1"]);
    assert!(t.policy_fetches >= 1);
    assert_eq!(
        cited_version(&staged_reqs.lock().unwrap()["ctr-d-000"]),
        Some(after_version)
    );
}
