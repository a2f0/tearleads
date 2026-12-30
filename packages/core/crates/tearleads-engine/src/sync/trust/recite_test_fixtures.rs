//! Shared fixtures for descendant re-citation wiring and step-repair tests.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;

use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, ack_from_mutation_request, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{TestRng, seed_container};

use crate::sync::SyncError;
use crate::sync::mutations::{
    derive_container_manifest_from_state, rebase_container_writer_projection,
};
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::{artifact_from_json, hex_lower};

pub(crate) fn seed_pinned_projection(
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

pub(in crate::sync) fn recite_ack_for(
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

pub(crate) fn leaf_bundle(proj: &Value) -> &Value {
    proj["path"].as_array().unwrap().last().unwrap()
}

pub(in crate::sync) struct BudgetedHttp<F: FnMut(&HttpRequest) -> HttpResponse> {
    pub(in crate::sync) inner: DynamicMockHttp<F>,
    pub(in crate::sync) max_steps: usize,
}

impl<F: FnMut(&HttpRequest) -> HttpResponse> HttpPort for BudgetedHttp<F> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.inner.send(request)
    }

    fn remaining_step_budget(&self) -> Option<usize> {
        Some(self.max_steps.saturating_sub(self.inner.requests.len()))
    }
}

pub(in crate::sync) struct StaleTreeFixture {
    pub(in crate::sync) world: World,
    pub(in crate::sync) mid_stale: Value,
    pub(in crate::sync) leaf_stale: Value,
    pub(in crate::sync) sib: Value,
    pub(in crate::sync) sub: Value,
}

impl StaleTreeFixture {
    pub(in crate::sync) fn new() -> Self {
        let mut world = World::up_to_date();
        let mid_stale = world.behind_its_parent(&world.child_current);
        let leaf_orig = folder_in(
            &mut TestRng(81),
            &world.child_current,
            "ctr-leaf",
            &world.alice,
        );
        let sibling_orig = folder_in(
            &mut TestRng(82),
            &world.child_current,
            "ctr-sib",
            &world.alice,
        );
        let child_orig = folder_in(&mut TestRng(83), &leaf_orig, "ctr-sub", &world.alice);
        let leaf_stale = rebase_container_writer_projection(&leaf_orig, &mid_stale).unwrap();
        let sib = rebase_container_writer_projection(&sibling_orig, &mid_stale).unwrap();
        let sub = rebase_container_writer_projection(&child_orig, &leaf_stale).unwrap();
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

pub(in crate::sync) type TreeHttpState = RefCell<(Value, Value, Value, Value, Vec<String>)>;

impl StaleTreeFixture {
    pub(in crate::sync) fn state_cell(&self) -> TreeHttpState {
        RefCell::new((
            self.mid_stale.clone(),
            self.leaf_stale.clone(),
            self.sib.clone(),
            self.sub.clone(),
            Vec::new(),
        ))
    }

    pub(in crate::sync) fn alice_lane(&self) -> DefaultSyncLaneExecutor {
        let mut exec = lane_of(&self.world.alice);
        exec.register_user_target(self.world.alice.target.clone());
        exec
    }
}

pub(in crate::sync) fn handle_leaf_rekey_error_tree_http(
    state: &TreeHttpState,
    status: u16,
    tag: &str,
    code: &str,
    req: &HttpRequest,
) -> HttpResponse {
    if req.url.ends_with("/containers/ctr-leaf/rekey") {
        state.borrow_mut().4.push(format!("{tag}:ctr-leaf"));
        return status_resp(status, &json!({ "error": tag, "code": code }));
    }
    if req.url.ends_with("/containers/ctr-leaf/recite")
        || req.url.ends_with("/containers/ctr-sub/recite")
    {
        return status_resp(403, &json!({ "error": "denied", "code": "forbidden" }));
    }
    handle_tree_http(state, false, req)
}

pub(in crate::sync) fn handle_deny_leaf_tree_http(
    state: &TreeHttpState,
    req: &HttpRequest,
) -> HttpResponse {
    handle_leaf_rekey_error_tree_http(state, 403, "deny", "forbidden", req)
}

pub(in crate::sync) fn assert_denied_leaf_recited_sib(err: &SyncError, state: TreeHttpState) {
    assert!(
        matches!(err, SyncError::ContainerKekRepairInaccessible { container_id } if container_id == "ctr-leaf"),
        "expected inaccessible leaf error, got {err:?}"
    );
    assert_eq!(
        state.into_inner().4,
        ["rekey:ctr-child", "deny:ctr-leaf", "recite:ctr-sib"]
    );
}

pub(in crate::sync) fn apply_rekey_ack(proj: &mut Value, parent_id: &str, body: &Value) -> Value {
    let prev_st = leaf_bundle(proj)["state"].clone();
    let ack = ack_from_mutation_request(body, Some(&prev_st), None, Some(parent_id), None);
    *proj = build_updated_proj_from_req(proj, body, &ack);
    ack
}

pub(in crate::sync) fn handle_tree_http(
    state: &TreeHttpState,
    forge_sib_recite: bool,
    req: &HttpRequest,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let mut st = state.borrow_mut();
    match req.url.rsplit_once("/containers/").map(|(_, rest)| rest) {
        Some("writer-projections/query") => {
            let proj = if body["containerIds"][0] == "ctr-child" {
                &st.0
            } else {
                &st.1
            };
            encode_container_query_response(&[proj])
        }
        Some("ctr-child/rekey") => {
            st.4.push("rekey:ctr-child".to_owned());
            let ack = apply_rekey_ack(&mut st.0, "ctr-other", &body);
            st.1 = rebase_container_writer_projection(&st.1, &st.0).unwrap();
            json_resp(200, &ack)
        }
        Some("ctr-leaf/rekey") => {
            st.4.push("rekey:ctr-leaf".to_owned());
            let ack = apply_rekey_ack(&mut st.1, "ctr-child", &body);
            json_resp(200, &ack)
        }
        Some("ctr-sib/recite") => {
            st.4.push("recite:ctr-sib".to_owned());
            json_resp(
                200,
                &recite_ack_for(&body, leaf_bundle(&st.2), NOW, forge_sib_recite),
            )
        }
        Some("ctr-sub/recite") => {
            st.4.push("recite:ctr-sub".to_owned());
            json_resp(200, &recite_ack_for(&body, leaf_bundle(&st.3), NOW, false))
        }
        _ => panic!("unexpected request {}", req.url),
    }
}
