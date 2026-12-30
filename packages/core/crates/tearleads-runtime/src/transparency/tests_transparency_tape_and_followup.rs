#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Runtime regression tests for Gate 3 transparency inside tape workflows
//! (step-machine fetch + mutation + replay across a pin advance) and `401
//! session_refresh_required` on a transparency proof follow-up.

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, PurgeProofLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyProofEnvelope, TransparencyVerificationPolicy,
};
use tearleads_engine::sync::artifact_from_json;
use tearleads_engine::transparency::{
    TransparencyEnforcementContext, capture_all_manifest_transparency_pins,
    enforce_transparency_proof_and_commit,
};

use super::tests_proto_transparency::{LOG_ID, ProtoLogFixture, bundle_envelope_json};
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::test_host::NativeCallbackHost;

const CHILD_ID: &str = "20000000-0000-4000-8000-0000000000c1";

fn decode_send_http_body(status: &Value) -> Value {
    let b64 = status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .and_then(|e| e["bodyBase64"].as_str())
        .expect("sendHttp bodyBase64");
    serde_json::from_slice(&decode_canonical_base64(b64).unwrap()).unwrap()
}

struct DeleteTapeFixture {
    host: NativeCallbackHost,
    state: WasmEngineState,
    fx: ProtoLogFixture,
    now_iso: String,
    now_unix: u64,
    child_manifest_hash: String,
    delete_req_id: u64,
    delete_event_hash: String,
}

/// Boots an authenticated runtime with a transparency manifest installed,
/// starts an uncached remote `deleteContainer` (which drives the step-machine
/// projection fetch via `run_step_machine_loop` -> `send_step_http_with_transparency`),
/// delivers the verified projection batch (advancing the pin from 0 -> 2), and
/// stops with `POST /containers/{CHILD_ID}/delete` in flight.
fn start_uncached_delete_to_mutation_step(seed: u8) -> DeleteTapeFixture {
    let (host, mut state, actor) = setup_authed_engine(true);
    let now_ms = host.now_ms();
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);
    let mut fx = ProtoLogFixture::new([seed; 32], [seed.wrapping_add(1); 32]);
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(fx.manifest()));

    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, CHILD_ID, Some(ROOT_ID), "Child", None);

    let (root_ctr, child_ctr) = {
        let mut rng = HostRng::new(&host);
        let root =
            build_container_fixture_impl(&mut rng, ORG_ID, ROOT_ID, None, None, &actor, None);
        let child = build_container_fixture_impl(
            &mut rng,
            ORG_ID,
            CHILD_ID,
            Some((ROOT_ID, &root)),
            None,
            &actor,
            None,
        );
        (root, child)
    };
    let idx_root = fx.append(&TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: ROOT_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: root_ctr.manifest_hash.clone(),
        },
    ));
    let idx_child = fx.append(&TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: CHILD_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: child_ctr.manifest_hash.clone(),
        },
    ));

    let mut proj_resp = projection_batch(ORG_ID, &[&root_ctr, &child_ctr]);
    proj_resp["transparencyProof"] = bundle_envelope_json(&fx.bundle_indices(
        2,
        0,
        &now_iso,
        now_unix - 10,
        &[idx_root, idx_child],
    ));

    let start = call_ok(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": CHILD_ID }),
    )["syncStatus"]
        .clone();
    let (proj_req_id, proj_method, proj_url, _) =
        find_http_effect(&start).expect("expected writer-projections query");
    assert_eq!(proj_method, "POST");
    assert!(proj_url.contains("/containers/writer-projections/query"));

    let after_proj = deliver_http_json(&host, &mut state, proj_req_id, 200, &proj_resp);
    let (delete_req_id, del_method, del_url, _) = find_http_effect(&after_proj)
        .unwrap_or_else(|| panic!("expected POST /containers/{{id}}/delete; got: {after_proj}"));
    assert_eq!(del_method, "POST");
    assert!(del_url.contains(&format!("/containers/{CHILD_ID}/delete")));

    let del_body = decode_send_http_body(&after_proj);
    let event_art = artifact_from_json(&del_body["event"]).unwrap();
    let event_digest = read_artifact(Some(&event_art), "event", |v| {
        access_event_hash(&AccessEvent::normalize(v)?)
    })
    .unwrap()
    .unwrap();
    DeleteTapeFixture {
        host,
        state,
        fx,
        now_iso,
        now_unix,
        child_manifest_hash: child_ctr.manifest_hash,
        delete_req_id,
        delete_event_hash: encode_lower_hex(&event_digest),
    }
}

#[test]
fn tape_step_machine_fetch_mutation_and_replay_across_pin_advance() {
    let mut f = start_uncached_delete_to_mutation_step(0x31);

    let purge_leaf = TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: CHILD_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        prev_hash: f.child_manifest_hash.clone(),
        event_hash: f.delete_event_hash.clone(),
        source_container_id: None,
    });
    let idx_purge = f.fx.append(&purge_leaf);
    let del_resp = json!({
        "containerId": CHILD_ID,
        "deleted": true,
        "transparencyProof": bundle_envelope_json(
            &f.fx.bundle(3, 2, &f.now_iso, f.now_unix - 5, idx_purge),
        ),
    });

    // Deliver the delete response: advances pin 2 -> 3, then replays step 1
    // (writer-projections step-machine fetch) and step 2 without diverging.
    let done = deliver_http_json(&f.host, &mut f.state, f.delete_req_id, 200, &del_resp);
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], true, "tape workflow diverged or failed: {wf}");
    assert_eq!(wf["operation"], "deleteContainer");

    let mut storage = HostStoragePort::new(&f.host);
    assert!(get_container(&mut storage, CHILD_ID).unwrap().is_none());
    let pin = get_transparency_log_pin(&mut storage, LOG_ID)
        .unwrap()
        .unwrap();
    assert_eq!(pin.latest_seen_checkpoint.unsigned.tree_size, 3);
}

#[test]
fn followup_401_session_refresh_preserves_server_may_have_committed() {
    let mut f = start_uncached_delete_to_mutation_step(0x41);
    let manifest = f.fx.manifest();

    // Concurrently advance the durable pin 2 -> 3 while POST /delete is in flight.
    let concurrent_leaf = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: "20000000-0000-4000-8000-0000000000c9".to_owned(),
        organization_id: ORG_ID.to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: "c".repeat(64),
    });
    let idx_concurrent = f.fx.append(&concurrent_leaf);
    {
        let mut storage = HostStoragePort::new(&f.host);
        let cap = capture_all_manifest_transparency_pins(&mut storage, &manifest).unwrap();
        let env = TransparencyProofEnvelope {
            logs: vec![f.fx.bundle(3, 2, &f.now_iso, f.now_unix - 8, idx_concurrent)],
        };
        let ctx = TransparencyEnforcementContext {
            manifest: &manifest,
            captured: &cap,
            envelope: &env,
            required_leaves: std::slice::from_ref(&concurrent_leaf),
            required_log_ids: &[],
            policy: TransparencyVerificationPolicy::default(),
            trust_domain: Some("https://api.example"),
            operation: "concurrent.advance",
            organization_id: None,
            now_unix_seconds: f.now_unix,
            now_iso: &f.now_iso,
        };
        let _ = enforce_transparency_proof_and_commit(&mut storage, &ctx).unwrap();
    }

    // Deliver the delete 200 OK built against captured pin=2 -> schedules /proofs/consistency?first=3&second=4.
    let purge_leaf = TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: CHILD_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        prev_hash: f.child_manifest_hash.clone(),
        event_hash: f.delete_event_hash.clone(),
        source_container_id: None,
    });
    let idx_purge = f.fx.append(&purge_leaf);
    let del_resp = json!({
        "containerId": CHILD_ID,
        "deleted": true,
        "transparencyProof": bundle_envelope_json(
            &f.fx.bundle(4, 2, &f.now_iso, f.now_unix - 5, idx_purge),
        ),
    });
    let pending_followup =
        deliver_http_json(&f.host, &mut f.state, f.delete_req_id, 200, &del_resp);
    assert!(
        pending_followup["lastWorkflowResult"].is_null(),
        "workflow must wait for consistency follow-up"
    );
    let (followup_req_id, method, url, _) =
        find_http_effect(&pending_followup).expect("expected /proofs/consistency follow-up");
    assert_eq!(method, "GET");
    assert!(
        url.contains("/proofs/consistency?first=3&second=4"),
        "unexpected follow-up URL: {url}"
    );

    // Deliver 401 session_refresh_required to the consistency follow-up.
    let after_401 = deliver_http_json(
        &f.host,
        &mut f.state,
        followup_req_id,
        401,
        &json!({
            "code": "session_refresh_required",
            "error": "Session expired",
        }),
    );
    let wf = &after_401["lastWorkflowResult"];
    assert_eq!(wf["ok"], false);
    assert_eq!(wf["operation"], "deleteContainer");
    assert_eq!(wf["errorCode"], "session_refresh_required");
    assert_eq!(
        wf["serverMayHaveCommitted"], true,
        "401 on follow-up after 2xx mutation must preserve serverMayHaveCommitted: true; got {wf}"
    );
    assert!(
        get_container(&mut HostStoragePort::new(&f.host), CHILD_ID)
            .unwrap()
            .is_some(),
        "unverified delete response must not delete local container"
    );
    assert_ne!(
        after_401["sessionStanding"], "usable",
        "401 on follow-up must still trigger session renewal; got {after_401}"
    );
}
