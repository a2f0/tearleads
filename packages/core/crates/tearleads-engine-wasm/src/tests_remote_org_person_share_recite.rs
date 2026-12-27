//! Tape-replay stability test for step-machine ancestor repair recites during
//! a person share workflow.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_engine::sync::mutations::rebase_container_writer_projection;
use tearleads_engine::sync::projections_wire::{
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};

use super::super::super::deleted_folders::store_folder;
use super::super::*;
use crate::tests_remote_mutations_fixtures::{
    behind_its_parent, build_recite_ack, build_share_ack, bundle_after, full_projection,
};

fn pin_bundle_row(
    host: &NativeCallbackHost,
    folder_id: &str,
    parent_id: Option<&str>,
    full_bundle: &Value,
) {
    store_folder(host, folder_id, parent_id, None);
    let served_b = to_served_access_manifest_bundle(full_bundle).unwrap();
    let hash = full_bundle["manifestHash"].as_str().unwrap().to_owned();
    let epoch = full_bundle["state"]["epoch"].as_i64().unwrap();
    let mut storage = HostStoragePort::new(host);
    let _ = advance_access_manifest_checkpoint(
        &mut storage,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: folder_id.to_owned(),
            epoch,
            manifest_hash: hash.clone(),
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
    let verified = VerifiedAccessManifestBundle {
        manifest_hash: hash,
        organization_id: ORG_ID.to_owned(),
        object_kind: "container".to_owned(),
        object_id: folder_id.to_owned(),
        epoch,
        bundle_digest: compute_access_manifest_bundle_digest(&served_b).unwrap(),
        bundle_json: served_b.to_string(),
        verified_at: NOW_ISO.to_owned(),
    };
    write_verified_manifest_bundles(&mut storage, &[verified], NOW_ISO).unwrap();
}

fn apply_rekey_to_projection(proj: &mut Value, req: &Value, ack: &Value) {
    let idx = proj["path"].as_array().unwrap().len() - 1;
    let prev_leaf = proj["path"][idx].clone();
    let next_bundle = bundle_after(req, &prev_leaf["state"]);
    let mut history = vec![prev_leaf];
    if let Some(prev_hist) = proj["containerKeks"][idx]["containerManifestHistory"].as_array() {
        history.extend(prev_hist.iter().cloned());
    }
    proj["path"][idx] = next_bundle.clone();
    proj["containerKeks"][idx] = json!({
        "containerId": req["event"]["objectId"],
        "accessManifestHash": next_bundle["manifestHash"],
        "containerKeyEpoch": ack["containerKek"]["containerKeyEpoch"],
        "containerKeyEpochId": ack["containerKek"]["containerKeyEpochId"],
        "containerManifestHistory": history,
        "keyEpoch": req["keyEpoch"],
        "keyEpochHash": ack["containerKek"]["keyEpochHash"],
        "keyring": req["keyring"],
        "keyringHash": ack["containerKek"]["keyringHash"],
        "keyTargetHash": ack["containerKek"]["keyTargetHash"],
        "parentContainerKeyEpochId": ack["containerKek"]["parentContainerKeyEpochId"],
        "recipientTargets": Value::Null,
        "wraps": req["wraps"],
    });
}

const MID_ID: &str = "aaaa0001-1111-4111-8111-111111111111";
const LEAF_ID: &str = "aaaa0002-2222-4222-8222-222222222222";
const SIB1_ID: &str = "aaaa0003-3333-4333-8333-333333333333";
const SIB2_ID: &str = "aaaa0004-4444-4444-8444-444444444444";
const DEST_ID: &str = "aaaa0005-5555-4555-8555-555555555555";

fn setup_stale_share_tree(shared: &Shared, alice: &LiveActor) -> (Value, Value, Value, Value) {
    let host = &shared.groups.host;
    let root = &shared.groups.container;
    let mid = container(host, MID_ID, Some((CONTAINER_ID, root)), None, alice);
    let leaf = container(host, LEAF_ID, Some((MID_ID, &mid)), None, alice);
    let sib1 = container(host, SIB1_ID, Some((MID_ID, &mid)), None, alice);
    let sib2 = container(host, SIB2_ID, Some((MID_ID, &mid)), None, alice);
    let dest = container(host, DEST_ID, None, None, alice);
    let mid_proj = behind_its_parent(
        host,
        root,
        &mid,
        (&alice.author, &alice.target, &alice.kem_sk),
        &StringMap::new(),
    );
    let leaf_proj = rebase_container_writer_projection(
        &full_projection(&leaf, &[root, &mid, &leaf]),
        &mid_proj,
    )
    .unwrap();
    pin_bundle_row(host, CONTAINER_ID, None, &mid_proj["path"][0]);
    pin_bundle_row(host, MID_ID, Some(CONTAINER_ID), &mid_proj["path"][1]);
    shared.pin_child_folder(SIB1_ID, Some(MID_ID), &sib1);
    shared.pin_child_folder(SIB2_ID, Some(MID_ID), &sib2);
    shared.pin_child_folder(DEST_ID, None, &dest);
    let sib1_state = complete_served_access_manifest_bundle(&sib1.bundle).unwrap()["state"].clone();
    let sib2_state = complete_served_access_manifest_bundle(&sib2.bundle).unwrap()["state"].clone();
    (mid_proj, leaf_proj, sib1_state, sib2_state)
}

#[test]
fn a_local_move_between_repair_recites_does_not_abort_a_share() {
    let mut shared = Shared::new();
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let (mut mid_proj, mut leaf_proj, sib1_state, sib2_state) =
        setup_stale_share_tree(&shared, &alice);
    let mut next = call_ok(
        &shared.groups.host,
        &mut shared.groups.state,
        "remoteContainerMutation",
        &json!({
            "operation": "share",
            "author": alice.credentials_json("seed")["author"],
            "containerId": LEAF_ID,
            "subjectId": BOB_ID,
            "accessLevel": "read",
        }),
    );
    let mut moved_during_recite = false;
    while next["activeHttpRequestIds"] != json!([]) {
        let (id, _, url, body) = first_http(&next);
        let answer = if url.ends_with(&format!("/auth/user-identity/{BOB_ID}")) {
            shared.groups.fx.bob.identity(BOB_ID)
        } else if url.contains(&format!("/auth/device-states/{BOB_ID}")) {
            let bob = &shared.groups.fx.bob;
            let mut devices = bob.first_device(BOB_ID, bob.epoch_secret[0]).0;
            if url.contains("?afterVersion=1") {
                devices["links"] = json!([]);
            }
            devices
        } else if url.ends_with("/writer-projections/query") {
            let cid = body["containerIds"][0].as_str().unwrap();
            served(if cid == MID_ID { &mid_proj } else { &leaf_proj })
        } else if url.ends_with(&format!("/containers/{MID_ID}/rekey")) {
            let ack = build_share_ack(&body, &mid_proj["path"][1]["state"]);
            apply_rekey_to_projection(&mut mid_proj, &body, &ack);
            leaf_proj = rebase_container_writer_projection(&leaf_proj, &mid_proj).unwrap();
            ack
        } else if url.ends_with(&format!("/containers/{LEAF_ID}/rekey")) {
            let ack = build_share_ack(&body, &leaf_proj["path"][2]["state"]);
            apply_rekey_to_projection(&mut leaf_proj, &body, &ack);
            ack
        } else if url.ends_with(&format!("/containers/{SIB1_ID}/recite")) {
            build_recite_ack(&body, &sib1_state, false)
        } else if url.ends_with(&format!("/containers/{SIB2_ID}/recite")) {
            let Groups { host, state, .. } = &mut shared.groups;
            let _ = call_ok(
                host,
                state,
                "moveContainer",
                &json!({ "containerId": SIB1_ID, "targetParentId": DEST_ID }),
            );
            moved_during_recite = true;
            build_recite_ack(&body, &sib2_state, false)
        } else if url.ends_with(&format!("/containers/{LEAF_ID}/share")) {
            let mut ack = build_share_ack(&body, &leaf_proj["path"][2]["state"]);
            ack["containerKek"]["keyringHash"] =
                leaf_proj["containerKeks"][2]["keyringHash"].clone();
            ack
        } else {
            panic!("unexpected request {url}");
        };
        let Groups { host, state, .. } = &mut shared.groups;
        next = deliver_json(host, state, id, 200, &answer);
        if !next["lastWorkflowResult"].is_null() {
            break;
        }
    }
    assert_eq!(next["lastWorkflowResult"]["ok"], true, "{next}");
    assert!(
        moved_during_recite,
        "expected repair recite pass to reach SIB2: {next}"
    );
    let mut storage = HostStoragePort::new(&shared.groups.host);
    for cid in [SIB1_ID, SIB2_ID] {
        let cp = get_access_manifest_checkpoint(&mut storage, "container", ORG_ID, cid)
            .unwrap()
            .unwrap();
        assert_eq!(cp.epoch, 2, "{cid} repair recite must persist");
    }
    assert!(
        get_local_intent(&mut storage, LocalIntentLane::ContainerMove, SIB1_ID)
            .unwrap()
            .is_some(),
        "queued local move intent must survive committed share"
    );
}
