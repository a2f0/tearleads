//! Step-tape integration test exercising real `resign_stale_group_entries`
//! inside `GroupPolicyStageDriver` for a stale staged parent cascading into its
//! nested child container.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{AuthoredPrincipalMutation, JournalSubmitOutcome};
use tearleads_engine::admin::policy_mutations::{PrincipalHeadRef, compute_authored_policy_head};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::executor::SignedAccessSideEffects;
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerRotationPlan, ContainerRotationPlanInput, UserEncryptionTarget,
    build_container_rekey_plan, rebase_container_writer_projection,
};
use tearleads_engine::sync::projections_wire::{
    HeldProjectionCitations, to_served_access_manifest_bundle,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use zeroize::Zeroizing;

use super::{
    STAGE_GROUP_ID, STAGE_ORG_ID, STAGE_USER_ID, exec_sql, json_http_resp, make_group_driver_spec,
};
use crate::commands_remote_org_remat::ContainerRewrite;
use crate::commands_remote_org_remat_plan::{
    PlannedGroupBatch, RematBatchState, RematClientPorts, RematMutationInputs,
};
use crate::commands_remote_org_remat_staged::submit_staged_group_commit;
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::{RecordedHttpStep, http_request_digest, is_mutating_http_request};
use crate::sync_effects::StepHttpPort;
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::build_container_fixture_impl;
use crate::tests_live_sync_fixtures::{LiveActor, trust_author};
use crate::tests_remote_mutations_fixtures::{full_projection, with_new_key};

const NOW_ISO: &str = "2026-12-28T20:00:00.000Z";

fn intern_bundle(bundles: &mut serde_json::Map<String, Value>, bundle: &Value) -> Value {
    if let Some(hash) = bundle.as_str() {
        return Value::String(hash.to_owned());
    }
    let hash = bundle["manifestHash"].as_str().unwrap().to_owned();
    let _ = bundles.insert(
        hash.clone(),
        to_served_access_manifest_bundle(bundle).unwrap(),
    );
    Value::String(hash)
}

fn encode_query_batch(projections: &[&Value]) -> Value {
    let mut bundles = serde_json::Map::new();
    let mut items = Vec::with_capacity(projections.len());
    for proj in projections {
        let path_hashes: Vec<Value> = proj["path"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| intern_bundle(&mut bundles, b))
            .collect();
        let mut wire = (*proj).clone();
        wire["path"] = Value::Array(path_hashes);
        if let Some(keks) = wire.get_mut("containerKeks").and_then(Value::as_array_mut) {
            for kek in keks {
                if let Some(hist) = kek
                    .get("containerManifestHistory")
                    .and_then(Value::as_array)
                    .cloned()
                {
                    let hashes: Vec<Value> = hist
                        .iter()
                        .map(|hb| intern_bundle(&mut bundles, hb))
                        .collect();
                    kek["containerManifestHistory"] = Value::Array(hashes);
                }
            }
        }
        let _ = wire.as_object_mut().unwrap().remove("policyEvidence");
        items.push(json!({
            "containerId": proj["containerId"],
            "projection": wire
        }));
    }
    json!({
        "bundles": bundles,
        "omittedBundles": [],
        "policyEvidenceByOrganization": {
            STAGE_ORG_ID: { "organizationPayloads": [] }
        },
        "results": items
    })
}

struct GroupResignSetup {
    alice: LiveActor,
    caller_keys: CallerUnwrapKeys,
    user_targets: StringMap<UserEncryptionTarget>,
    root_plan: ContainerRotationPlan,
    parent_plan_1: ContainerRotationPlan,
    child_plan_1: ContainerRotationPlan,
    temp_keks: StringMap<Zeroizing<[u8; 32]>>,
    parent_v2: Value,
    parent_v2_hash: String,
    child_v1: Value,
}

fn build_three_level_projections(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    alice: &LiveActor,
) -> (Value, Value, Value) {
    let root_fx =
        build_container_fixture_impl(rng, STAGE_ORG_ID, "ctr-root", None, None, alice, None);
    let parent_fx = build_container_fixture_impl(
        rng,
        STAGE_ORG_ID,
        "ctr-parent",
        Some(("ctr-root", &root_fx)),
        None,
        alice,
        None,
    );
    let child_fx = build_container_fixture_impl(
        rng,
        STAGE_ORG_ID,
        "ctr-child",
        Some(("ctr-parent", &parent_fx)),
        None,
        alice,
        None,
    );
    (
        full_projection(&root_fx, &[&root_fx]),
        full_projection(&parent_fx, &[&root_fx, &parent_fx]),
        full_projection(&child_fx, &[&root_fx, &parent_fx, &child_fx]),
    )
}

impl GroupResignSetup {
    fn new(host: &NativeCallbackHost) -> Self {
        let keys = crate::tests_remote_org_mutations::gen_keys(0xA1);
        let mut alice = crate::tests_remote_org_identities::live_actor(&keys, STAGE_ORG_ID);
        STAGE_USER_ID.clone_into(&mut alice.author.signer_user_id);
        STAGE_USER_ID.clone_into(&mut alice.target.user_id);
        let mut rng = HostRng::new(host);
        let (root_proj, parent_v1, child_v1) = build_three_level_projections(&mut rng, &alice);

        let mut caller_keys = CallerUnwrapKeys::default();
        let _ = caller_keys
            .user_secret_keys_by_fingerprint
            .insert(alice.target.key_fingerprint.clone(), alice.kem_sk.clone());
        let user_targets = StringMap::from([(STAGE_USER_ID.to_owned(), alice.target.clone())]);
        let group_policies = StringMap::new();
        let checkpoints = RecipientCheckpoints::load(&mut HostStoragePort::new(host)).unwrap();
        let mut temp_keks = StringMap::new();
        let plan_one =
            |rng: &mut HostRng<'_, NativeCallbackHost>, proj: &Value, keks: &StringMap<_>| {
                build_container_rekey_plan(
                    &PureRustBulkCrypto,
                    rng,
                    &ContainerRotationPlanInput {
                        projection: proj,
                        keyring_entries_override: None,
                        author: &alice.author,
                        caller_keys: &caller_keys,
                        user_targets: &user_targets,
                        group_policies: &group_policies,
                        checkpoints: &checkpoints,
                        known_keks: keks,
                        signed_at: NOW_ISO,
                    },
                )
                .unwrap()
            };
        let root_plan = plan_one(&mut rng, &root_proj, &temp_keks);
        let _ = temp_keks.insert(
            root_plan.container_key_epoch_id.clone(),
            root_plan.container_kek.clone(),
        );
        let parent_on_root =
            rebase_container_writer_projection(&parent_v1, &root_plan.writer_projection).unwrap();
        let parent_plan_1 = plan_one(&mut rng, &parent_on_root, &temp_keks);
        let _ = temp_keks.insert(
            parent_plan_1.container_key_epoch_id.clone(),
            parent_plan_1.container_kek.clone(),
        );
        let child_on_parent =
            rebase_container_writer_projection(&child_v1, &parent_plan_1.writer_projection)
                .unwrap();
        let child_plan_1 = plan_one(&mut rng, &child_on_parent, &temp_keks);
        let _ = temp_keks.insert(
            child_plan_1.container_key_epoch_id.clone(),
            child_plan_1.container_kek.clone(),
        );
        let parent_v2 = with_new_key(
            host,
            &parent_v1,
            (&alice.author, &alice.target, &alice.kem_sk),
            &group_policies,
        );
        let child_after_parent_v2 =
            rebase_container_writer_projection(&child_v1, &parent_v2).unwrap();
        let parent_v2_hash = parent_v2["path"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .get("manifestHash")
            .and_then(Value::as_str)
            .unwrap()
            .to_owned();
        Self {
            alice,
            caller_keys,
            user_targets,
            root_plan,
            parent_plan_1,
            child_plan_1,
            temp_keks,
            parent_v2,
            parent_v2_hash,
            child_v1: child_after_parent_v2,
        }
    }

    fn base_rewrite(&self) -> ContainerRewrite {
        let plans = [&self.root_plan, &self.parent_plan_1, &self.child_plan_1];
        let projections_by_id = plans
            .iter()
            .map(|p| (p.head.container_id.clone(), p.writer_projection.clone()))
            .collect();
        ContainerRewrite {
            state: RematBatchState {
                projections_by_id,
                authored_paths: plans.iter().map(|p| p.writer_projection.clone()).collect(),
                rotated_container_ids: StringSet::new(),
                temp_keks: self.temp_keks.clone(),
            },
            member_heads: Vec::new(),
            group_batch: PlannedGroupBatch {
                heads: plans.iter().map(|p| p.head.clone()).collect(),
                requests: plans.iter().map(|p| p.request.clone()).collect(),
                carried_container_ids: ["ctr-parent", "ctr-child"]
                    .map(str::to_owned)
                    .into_iter()
                    .collect(),
            },
            renewed: StringSet::new(),
        }
    }
}

fn answer_group_resign_req(
    req: &HttpRequest,
    parent_v2: &Value,
    child_v1: &Value,
    chunk_put_count: &mut usize,
    uploaded_batches: &mut Vec<Vec<String>>,
) -> HttpResponse {
    let body: Value = if req.body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&req.body).unwrap()
    };
    if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
        let ids = ["ctr-parent", "ctr-child"];
        return json_http_resp(
            201,
            &json!({
                "stageId": "stage-grp-resign", "expectedContainerIds": ids,
                "stagedContainerIds": [], "missingContainerIds": ids,
                "staleContainerIds": [], "expiresAt": "2026-12-28T20:15:00.000Z"
            }),
        );
    }
    if req.method == HttpMethod::Put && req.url.ends_with("/stage-grp-resign/chunks") {
        *chunk_put_count += 1;
        let ids: Vec<String> = body["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["containerId"].as_str().unwrap().to_owned())
            .collect();
        uploaded_batches.push(ids);
        let stale = if *chunk_put_count == 1 {
            json!(["ctr-parent"])
        } else {
            json!([])
        };
        return json_http_resp(
            200,
            &json!({
                "stageId": "stage-grp-resign",
                "expectedContainerIds": ["ctr-parent", "ctr-child"],
                "stagedContainerIds": ["ctr-parent", "ctr-child"],
                "missingContainerIds": [],
                "staleContainerIds": stale,
                "expiresAt": "2026-12-28T20:15:00.000Z"
            }),
        );
    }
    if req.url.ends_with("/containers/writer-projections/query") {
        return json_http_resp(200, &encode_query_batch(&[parent_v2, child_v1]));
    }
    if req.method == HttpMethod::Delete && req.url.contains("/containers/carried-rekey-stages/") {
        return json_http_resp(204, &Value::Null);
    }
    assert!(
        req.url.ends_with("/policy-commit"),
        "unexpected request: {:?} {}",
        req.method,
        req.url
    );
    let grp_head = compute_authored_policy_head(&body["groupPolicy"]).unwrap();
    let org_head = compute_authored_policy_head(&body["organizationPolicy"]).unwrap();
    let to_receipt = |h: &PrincipalHeadRef| {
        json!({
            "createdAt": NOW_ISO,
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
    json_http_resp(
        200,
        &json!({
            "groupPolicy": to_receipt(&grp_head),
            "organizationPolicy": to_receipt(&org_head)
        }),
    )
}

type GroupResignRunResult = (
    Result<JournalSubmitOutcome, tearleads_engine::sync::SyncError>,
    ContainerRewrite,
    Vec<Vec<String>>,
    Vec<HttpMethod>,
);

fn drive_group_resign_tape(
    host: &NativeCallbackHost,
    setup: &GroupResignSetup,
    spec: &crate::commands_remote_org_groups_parse::GroupCommitSpec,
    base_compound: &Value,
    inputs: &RematMutationInputs<'_>,
) -> GroupResignRunResult {
    let (mut tape, mut uploaded_batches, mut seen_methods) = (Vec::new(), Vec::new(), Vec::new());
    let mut rng_tape = Zeroizing::new(Vec::new());
    let mut chunk_put_count = 0_usize;
    let clock = FixedClock(6_500);
    loop {
        let mut storage = HostStoragePort::new(host);
        exec_sql(&mut storage, "SAVEPOINT staged_group_resign_test");
        let mut step_rng = HostRng::with_tape(host, &mut rng_tape);
        let mut http = StepHttpPort::tape(
            tape.iter()
                .map(|s: &RecordedHttpStep| RecordedHttpStep {
                    request_digest: s.request_digest,
                    mutating: s.mutating,
                    response: s.response.clone(),
                    answered_at_ms: s.answered_at_ms,
                })
                .collect(),
        );
        let mut client = AdminHttpClient::new("https://api.test", &mut http, &clock).unwrap();
        let _ = client.set_session(SessionContext {
            user_id: STAGE_USER_ID.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 6_500,
            login_ws_ticket: None,
        });
        let (mut held, mut signers, mut warmed) = (
            HeldProjectionCitations::default(),
            WriterKeyMap::default(),
            Vec::new(),
        );
        trust_author(&mut signers, &setup.alice.author);
        let mut ports = RematClientPorts {
            storage: &mut storage,
            client: &mut client,
            rng: &mut step_rng,
            held: &mut held,
            signers: &mut signers,
            warmed_chains: &mut warmed,
        };
        let mut rewrite = setup.base_rewrite();
        let mut mutation = AuthoredPrincipalMutation::Compound {
            group_id: STAGE_GROUP_ID.to_owned(),
            request: base_compound.clone(),
        };
        let result =
            submit_staged_group_commit(&mut ports, inputs, &mut rewrite, spec, &mut mutation);
        let yielded = matches!(&result, Err(err) if err.is_step_http_yield())
            || matches!(
                &result,
                Ok(JournalSubmitOutcome::OutcomeUnknown { error }) if error.is_step_http_yield()
            );
        if yielded {
            exec_sql(
                &mut storage,
                "ROLLBACK TO SAVEPOINT staged_group_resign_test",
            );
            exec_sql(&mut storage, "RELEASE SAVEPOINT staged_group_resign_test");
            let req = http.take_captured().unwrap();
            seen_methods.push(req.method);
            let resp = answer_group_resign_req(
                &req,
                &setup.parent_v2,
                &setup.child_v1,
                &mut chunk_put_count,
                &mut uploaded_batches,
            );
            tape.push(RecordedHttpStep {
                request_digest: http_request_digest(&req),
                mutating: is_mutating_http_request(&req),
                response: Ok(resp),
                answered_at_ms: 6_500,
            });
            continue;
        }
        exec_sql(&mut storage, "RELEASE SAVEPOINT staged_group_resign_test");
        return (result, rewrite, uploaded_batches, seen_methods);
    }
}

#[test]
fn group_policy_stage_driver_resigns_stale_parent_and_cascades_to_child() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let (_base_author, mut spec, base_compound) = make_group_driver_spec(&host);
    let setup = GroupResignSetup::new(&host);
    spec.caller_keys = setup.caller_keys.clone();
    let group_policies = StringMap::new();
    let sink = RefCell::new(SignedAccessSideEffects::default());
    let inputs = RematMutationInputs {
        author: &setup.alice.author,
        user_targets: &setup.user_targets,
        user_chain_histories: None,
        caller_keys: &setup.caller_keys,
        group_policies: &group_policies,
        signed_access_sink: &sink,
        now_iso: NOW_ISO,
    };
    let (outcome, final_rewrite, uploaded_batches, seen_methods) =
        drive_group_resign_tape(&host, &setup, &spec, &base_compound, &inputs);

    let ok = outcome.unwrap();
    assert!(
        matches!(ok, JournalSubmitOutcome::Committed { .. }),
        "expected Committed, got {ok:?}"
    );
    assert!(!seen_methods.contains(&HttpMethod::Delete));
    assert_eq!(uploaded_batches.len(), 2);
    assert_eq!(
        uploaded_batches[1],
        vec!["ctr-parent".to_owned(), "ctr-child".to_owned()]
    );
    assert_eq!(final_rewrite.group_batch.heads[1].epoch, 3);
    assert_eq!(
        final_rewrite.group_batch.requests[1]
            .pointer("/event/previousManifestHash")
            .and_then(Value::as_str),
        Some(setup.parent_v2_hash.as_str())
    );
    assert_eq!(
        final_rewrite.group_batch.heads[2]
            .state
            .get("parentManifestHash")
            .and_then(Value::as_str),
        Some(final_rewrite.group_batch.heads[1].manifest_hash.as_str())
    );
    let new_parent_kek_id = final_rewrite.group_batch.requests[1]
        .pointer("/keyEpoch/id")
        .and_then(Value::as_str)
        .unwrap();
    assert_eq!(
        final_rewrite.group_batch.requests[2]
            .pointer("/parentKekRef/containerKeyEpochId")
            .and_then(Value::as_str),
        Some(new_parent_kek_id)
    );
}
