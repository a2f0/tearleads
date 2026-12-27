//! Regression and failure-isolation tests for Phase 1.3a descendant re-citation
//! across container move replay, synchronous ancestor KEK repair, and resumable
//! `RepairDocumentAncestorsStep`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;

use crate::blobs::PureRustBulkCrypto;
use crate::editing::move_container as queue_move_container;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, ack_from_mutation_request, authed_mock_client, make_ctx,
    signer_keys_for,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng, seed_container};

use super::mutations::ancestor_repair::projection_for_wrapping;
use super::mutations::{
    ContainerMoveReplayOutcome, derive_container_manifest_from_state,
    projection_with_current_ancestors, rebase_container_writer_projection, rekey_container,
    replay_container_move_intent,
};
use super::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use super::projections_wire::HeldProjectionCitations;
use super::step_repair_stale_tests::lane_of;
use super::{artifact_from_json, hex_lower};

fn seed_pinned_projection(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    org_id: &str,
    projection: &Value,
) {
    let path = projection["path"].as_array().unwrap();
    let mut rows = Vec::with_capacity(path.len());
    for bundle in path {
        let state = &bundle["state"];
        let cid = state["containerId"].as_str().unwrap().to_owned();
        let parent_id = state["parentContainerId"].as_str();
        let epoch = state["epoch"].as_i64().unwrap();
        let mh = bundle["manifestHash"].as_str().unwrap().to_owned();
        seed_container(db, &cid, org_id, parent_id, parent_id.is_none());
        let _ = advance_access_manifest_checkpoint(
            db,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: cid.clone(),
                epoch,
                manifest_hash: mh.clone(),
                updated_at: NOW.to_owned(),
            },
        )
        .unwrap();
        let served = to_served_access_manifest_bundle(bundle).unwrap();
        let digest = compute_access_manifest_bundle_digest(&served).unwrap();
        rows.push(VerifiedAccessManifestBundle {
            manifest_hash: mh,
            organization_id: org_id.to_owned(),
            object_kind: "container".to_owned(),
            object_id: cid,
            epoch,
            bundle_json: serde_json::to_string(&served).unwrap(),
            bundle_digest: digest,
            verified_at: NOW.to_owned(),
        });
    }
    write_verified_manifest_bundles(db, &rows, NOW).unwrap();
}

pub(super) fn recite_ack_for(
    req_body: &Value,
    prev_bundle: &Value,
    now_iso: &str,
    forge_digest: bool,
) -> Value {
    let ev_art = artifact_from_json(&req_body["event"]).unwrap();
    let ev_hash = read_artifact(Some(&ev_art), "ev", |v| {
        let ev = AccessEvent::normalize(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&access_event_hash(&ev)?))
    })
    .unwrap()
    .unwrap();
    let prev_st = &prev_bundle["state"];
    let cid = prev_st["containerId"].as_str().unwrap();
    let org_id = prev_st["organizationId"].as_str().unwrap();
    let epoch = prev_st["epoch"].as_u64().unwrap() + 1;
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": cid, "organizationId": org_id, "epoch": epoch,
        "previousManifestHash": prev_bundle["manifestHash"], "eventHash": ev_hash,
        "parentContainerId": prev_st["parentContainerId"],
        "parentManifestHash": prev_st["parentManifestHash"],
        "metadataDocumentId": prev_st["metadataDocumentId"], "systemSlot": prev_st["systemSlot"],
        "containerKeyEpochId": prev_st["containerKeyEpochId"],
        "containerKeyPublicKey": prev_st["containerKeyPublicKey"],
        "directGrants": prev_st["directGrants"],
        "referencedPrincipalHeads": prev_st["referencedPrincipalHeads"],
        "referencedUserDeviceHeads": prev_st["referencedUserDeviceHeads"],
    }))
    .unwrap();
    let served = to_served_access_manifest_bundle(&json!({
        "event": { "body": req_body["body"], "event": req_body["event"], "eventHash": ev_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    }))
    .unwrap();
    let digest = if forge_digest {
        "00".repeat(32)
    } else {
        compute_access_manifest_bundle_digest(&served).unwrap()
    };
    json!({
        "bundleDigest": digest, "containerId": cid, "organizationId": org_id,
        "parentId": prev_st["parentContainerId"], "systemSlot": Value::Null,
        "manifestHead": { "epoch": epoch, "manifestHash": req_body["expectedManifestHash"] },
        "eventHash": ev_hash, "createdAt": now_iso, "updatedAt": now_iso,
    })
}

fn leaf_bundle(proj: &Value) -> &Value {
    proj["path"].as_array().unwrap().last().unwrap()
}

fn run_move_replay_with_descendant(forge_recite: bool) {
    let mut world = World::up_to_date();
    let parent = &world.other.writer_projection;
    let next = folder_in(&mut TestRng(71), parent, "ctr-next", &world.alice);
    let grandchild = folder_in(
        &mut TestRng(72),
        &world.child_current,
        "ctr-grandchild",
        &world.alice,
    );
    seed_pinned_projection(&mut world.db, "org-1", &next);
    seed_pinned_projection(&mut world.db, "org-1", &grandchild);

    queue_move_container(
        &mut world.db,
        &mut TestRng(73),
        "ctr-child",
        "ctr-next",
        NOW,
    )
    .unwrap();
    let intent = get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child")
        .unwrap()
        .unwrap();

    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.alice.target.clone());
    exec.prime_verified_container_projection("ctr-grandchild".to_owned(), grandchild.clone());

    let child_proj = world.child_current.clone();
    let grandchild_leaf = leaf_bundle(&grandchild).clone();
    let move_hash: RefCell<Option<String>> = RefCell::new(None);
    let recite_deps: RefCell<Vec<String>> = RefCell::new(Vec::new());
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if req.url.ends_with("/containers/writer-projections/query") {
            let asked = body["containerIds"].as_array().unwrap();
            let found: Vec<&Value> = asked
                .iter()
                .map(|id| if id == "ctr-next" { &next } else { &child_proj })
                .collect();
            return encode_container_query_response(&found);
        }
        if req.url.ends_with("/containers/ctr-child/move") {
            let prev_st = &leaf_bundle(&child_proj)["state"];
            let ack = ack_from_mutation_request(&body, Some(prev_st), None, Some("ctr-next"), None);
            *move_hash.borrow_mut() = Some(
                ack["manifestHead"]["manifestHash"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
            return json_resp(200, &ack);
        }
        if req.url.ends_with("/containers/ctr-grandchild/recite") {
            let deps: Vec<String> = body["event"]["dependencyManifestHashes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
            *recite_deps.borrow_mut() = deps;
            return json_resp(
                200,
                &recite_ack_for(&body, &grandchild_leaf, NOW, forge_recite),
            );
        }
        panic!("unexpected request {}", req.url);
    });
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0xA11CE);
    let mut held = HeldProjectionCitations::default();
    let out = replay_container_move_intent(
        &mut exec,
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        &intent,
        NOW,
    )
    .unwrap();
    assert_eq!(out, ContainerMoveReplayOutcome::Settled);
    assert!(
        get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child")
            .unwrap()
            .is_none()
    );
    let post_move_hash = move_hash.into_inner().expect("move was sent");
    let deps = recite_deps.into_inner();
    assert!(
        deps.contains(&post_move_hash),
        "missing post-move hash {post_move_hash}: {deps:?}"
    );
    let cp = get_access_manifest_checkpoint(&mut world.db, "container", "org-1", "ctr-grandchild")
        .unwrap()
        .unwrap();
    if forge_recite {
        assert_eq!(cp.epoch, 1, "forged recite must roll back local checkpoint");
        let incidents = list_security_incidents(&mut world.db, 10).unwrap();
        assert!(
            incidents
                .iter()
                .any(|i| i.operation == "container.recite" && i.code == "hash_mismatch"),
            "expected container.recite hash_mismatch incident: {incidents:?}"
        );
    } else {
        assert_eq!(cp.epoch, 2, "recite must advance grandchild checkpoint");
        assert!(
            exec.cached_verified_container_projection("ctr-grandchild")
                .is_none()
        );
    }
}

#[test]
fn move_replay_recites_pinned_descendant_and_evicts_cached_projection() {
    run_move_replay_with_descendant(false);
}

#[test]
fn move_replay_isolates_forged_recite_ack_and_records_incident() {
    run_move_replay_with_descendant(true);
}

pub(super) struct StaleTreeFixture {
    pub(super) world: World,
    pub(super) mid_stale: Value,
    pub(super) leaf_stale: Value,
    pub(super) sib: Value,
    pub(super) sub: Value,
}

impl StaleTreeFixture {
    pub(super) fn new() -> Self {
        let mut world = World::up_to_date();
        let mid_stale = world.behind_its_parent(&world.child_current);
        let leaf_orig = folder_in(
            &mut TestRng(81),
            &world.child_current,
            "ctr-leaf",
            &world.alice,
        );
        let sib_orig = folder_in(
            &mut TestRng(82),
            &world.child_current,
            "ctr-sib",
            &world.alice,
        );
        let sub_orig = folder_in(&mut TestRng(83), &leaf_orig, "ctr-sub", &world.alice);
        let leaf_stale = rebase_container_writer_projection(&leaf_orig, &mid_stale).unwrap();
        let sib = rebase_container_writer_projection(&sib_orig, &mid_stale).unwrap();
        let sub = rebase_container_writer_projection(&sub_orig, &leaf_stale).unwrap();
        seed_pinned_projection(&mut world.db, "org-1", &sib);
        seed_pinned_projection(&mut world.db, "org-1", &sub);
        Self {
            world,
            mid_stale,
            leaf_stale,
            sib,
            sub,
        }
    }
}

pub(super) fn handle_tree_http(
    state: &RefCell<(Value, Value, Value, Value, Vec<String>)>,
    forge_sib_recite: bool,
    req: &HttpRequest,
) -> tearleads_client::ports::HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let mut st = state.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        let cid = body["containerIds"][0].as_str().unwrap();
        let proj = if cid == "ctr-child" { &st.0 } else { &st.1 };
        return encode_container_query_response(&[proj]);
    }
    if req.url.ends_with("/containers/ctr-child/rekey") {
        st.4.push("rekey:ctr-child".to_owned());
        let prev_st = leaf_bundle(&st.0)["state"].clone();
        let ack = ack_from_mutation_request(&body, Some(&prev_st), None, Some("ctr-other"), None);
        let next_mid = build_updated_proj_from_req(&st.0, &body, &ack);
        st.1 = rebase_container_writer_projection(&st.1, &next_mid).unwrap();
        st.0 = next_mid;
        return json_resp(200, &ack);
    }
    if req.url.ends_with("/containers/ctr-leaf/rekey") {
        st.4.push("rekey:ctr-leaf".to_owned());
        let prev_st = leaf_bundle(&st.1)["state"].clone();
        let ack = ack_from_mutation_request(&body, Some(&prev_st), None, Some("ctr-child"), None);
        st.1 = build_updated_proj_from_req(&st.1, &body, &ack);
        return json_resp(200, &ack);
    }
    if req.url.ends_with("/containers/ctr-sib/recite") {
        st.4.push("recite:ctr-sib".to_owned());
        let ack = recite_ack_for(&body, leaf_bundle(&st.2), NOW, forge_sib_recite);
        return json_resp(200, &ack);
    }
    if req.url.ends_with("/containers/ctr-sub/recite") {
        st.4.push("recite:ctr-sub".to_owned());
        let ack = recite_ack_for(&body, leaf_bundle(&st.3), NOW, false);
        return json_resp(200, &ack);
    }
    panic!("unexpected request {}", req.url);
}

#[derive(Clone, Copy)]
enum SyncRepairMode {
    Wrap,
    Share,
    Rekey,
}

fn run_sync_ancestor_repair(mode: SyncRepairMode) -> Vec<String> {
    let mut fx = StaleTreeFixture::new();
    let caller_keys = fx.world.alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), fx.world.alice.target.clone())]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&fx.world.alice, &fx.world.bob]);
    let ctx = make_ctx(
        &fx.world.alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let state = RefCell::new((
        fx.mid_stale.clone(),
        fx.leaf_stale.clone(),
        fx.sib.clone(),
        fx.sub.clone(),
        Vec::<String>::new(),
    ));
    let mut http = DynamicMockHttp::new(|req| handle_tree_http(&state, false, req));
    let clock = FixedClock(4_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = TestRng(88);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::new();
    let crypto = PureRustBulkCrypto;
    match mode {
        SyncRepairMode::Wrap => {
            let _ = projection_for_wrapping(
                &mut fx.world.db,
                &mut client,
                &crypto,
                &mut rng,
                &mut held,
                &fx.leaf_stale,
                &ctx,
                &mut known_keks,
            )
            .unwrap()
            .expect("wrap repair should update stale path");
        }
        SyncRepairMode::Share => {
            let _ = projection_with_current_ancestors(
                &mut fx.world.db,
                &mut client,
                &crypto,
                &mut rng,
                &mut held,
                "ctr-leaf",
                fx.leaf_stale.clone(),
                &ctx,
                &mut known_keks,
            )
            .unwrap();
        }
        SyncRepairMode::Rekey => {
            let _ = rekey_container(
                &mut fx.world.db,
                &mut client,
                &crypto,
                &mut rng,
                &mut held,
                &fx.leaf_stale,
                None,
                &ctx,
                &mut known_keks,
            )
            .unwrap();
        }
    }
    state.into_inner().4
}

#[test]
fn ancestor_repair_recites_descendants_respecting_purpose_subtree_scope() {
    assert_eq!(
        run_sync_ancestor_repair(SyncRepairMode::Wrap),
        [
            "rekey:ctr-child",
            "rekey:ctr-leaf",
            "recite:ctr-sib",
            "recite:ctr-sub"
        ]
    );
    assert_eq!(
        run_sync_ancestor_repair(SyncRepairMode::Share),
        ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]
    );
    assert_eq!(
        run_sync_ancestor_repair(SyncRepairMode::Rekey),
        ["rekey:ctr-child", "recite:ctr-sib", "rekey:ctr-leaf"]
    );
}
