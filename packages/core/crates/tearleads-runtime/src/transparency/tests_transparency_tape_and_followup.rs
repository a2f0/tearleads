#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Runtime regression tests for Gate 3 transparency inside tape workflows
//! (step-machine fetch + mutation + replay across a pin advance) and `401
//! session_refresh_required` on a transparency proof follow-up.

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
#[cfg(feature = "dev-services")]
use tearleads_client::repos::document_attribution::list_document_verified_attribution;
use tearleads_core::encode_lower_hex;
#[cfg(feature = "dev-services")]
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::device::state::UserDeviceState;
#[cfg(feature = "dev-services")]
use tearleads_core::keying::document::document_content_key_bundle_hash;
use tearleads_core::keying::read_artifact;
#[cfg(feature = "dev-services")]
use tearleads_core::transparency::DocumentContentKeyBundleLeaf;
use tearleads_core::transparency::test_log::TestLog;
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, PurgeProofLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    UserDeviceStateHeadLeaf,
};
use tearleads_engine::sync::artifact_from_json;

#[cfg(feature = "dev-services")]
use super::tests_proto_transparency::{LOG_ID, leaf_proof};
use super::tests_proto_transparency::{
    advance_pin, bundle_envelope_json, pinned_tree_size, staging_log, trusting,
};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, PERSONAL_ORG, RootKeys, TEST_USER_ID, answer_request, drive_workflow,
    serve_request,
};
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::org::tests_remote_unanswered_rotation::{Install, pending};
#[cfg(feature = "dev-services")]
use crate::remote::seed::tests_seed_local::sync_tests::mock_server::{
    SeedSyncServer, StoredContainer,
};
use crate::remote::tests_mutations::ROOT_ID;
#[cfg(feature = "dev-services")]
use crate::remote::tests_mutations::upsert_root;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
#[cfg(feature = "dev-services")]
use crate::sync::tests_live_sync::RUNTIME_SEED;
use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    deliver_http_json, expect_post, find_http_effect, sync_step_json,
};
use crate::test_host::NativeCallbackHost;

const CHILD_ID: &str = "20000000-0000-4000-8000-0000000000c1";

pub(super) fn ctr_manifest_leaf(object_id: &str, manifest_hash: &str) -> TransparencyLeaf {
    TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: object_id.to_owned(),
        organization_id: ORG_ID.to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: manifest_hash.to_owned(),
    })
}

fn ctr_purge_leaf(object_id: &str, prev_hash: &str, event_hash: &str) -> TransparencyLeaf {
    TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: object_id.to_owned(),
        organization_id: ORG_ID.to_owned(),
        prev_hash: prev_hash.to_owned(),
        event_hash: event_hash.to_owned(),
        source_container_id: None,
    })
}

#[cfg(feature = "dev-services")]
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
    fx: TestLog,
    now_iso: String,
    now_unix: u64,
    child_manifest_hash: String,
    delete_req_id: u64,
    delete_event_hash: String,
}

impl DeleteTapeFixture {
    /// Answers the delete with a proof against the pin it was sent with, a tree of 2.
    fn answer_delete(&mut self, tree_size: usize) -> Value {
        let purge_leaf =
            ctr_purge_leaf(CHILD_ID, &self.child_manifest_hash, &self.delete_event_hash);
        let idx_purge = self.fx.append(&purge_leaf);
        let proof = self.fx.at(&self.now_iso).bundle(
            (tree_size, tree_size),
            (2, 2),
            self.now_unix - 5,
            &[idx_purge],
        );
        let body = json!({
            "containerId": CHILD_ID,
            "deleted": true,
            "transparencyProof": bundle_envelope_json(&proof),
        });
        deliver_http_json(&self.host, &mut self.state, self.delete_req_id, 200, &body)
    }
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
    let mut fx = staging_log(seed, seed.wrapping_add(1));
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(trusting(&fx)));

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
    let idx_root = fx.append(&ctr_manifest_leaf(ROOT_ID, &root_ctr.manifest_hash));
    let idx_child = fx.append(&ctr_manifest_leaf(CHILD_ID, &child_ctr.manifest_hash));

    let mut proj_resp = projection_batch(ORG_ID, &[&root_ctr, &child_ctr]);
    proj_resp["transparencyProof"] = bundle_envelope_json(&fx.at(&now_iso).bundle(
        (2, 2),
        (0, 0),
        now_unix - 10,
        &[idx_root, idx_child],
    ));

    let start = crate::test_host::start_purge_rpc_proto(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::delete_container(CHILD_ID),
    );
    let proj_req = crate::test_host::find_send_http_effect(&start)
        .expect("expected writer-projections query")
        .clone();
    assert_eq!(
        proj_req.method(),
        tearleads_proto::engine::v1::SyncHttpMethod::Post
    );
    assert!(
        proj_req
            .url
            .contains("/containers/writer-projections/query")
    );

    let after_proj = crate::test_host::deliver_http_json_proto(
        &host,
        &mut state,
        proj_req.request_id,
        200,
        &proj_resp,
    );
    let del_req = crate::test_host::find_send_http_effect(&after_proj)
        .unwrap_or_else(|| panic!("expected POST /containers/{{id}}/delete; got: {after_proj:?}"))
        .clone();
    assert_eq!(
        del_req.method(),
        tearleads_proto::engine::v1::SyncHttpMethod::Post
    );
    assert!(
        del_req
            .url
            .contains(&format!("/containers/{CHILD_ID}/delete"))
    );

    let del_body = crate::test_host::decode_send_http_body(&del_req);
    let delete_req_id = del_req.request_id;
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

    // Deliver the delete response: advances pin 2 -> 3, then replays step 1
    // (writer-projections step-machine fetch) and step 2 without diverging.
    let done = f.answer_delete(3);
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], true, "tape workflow diverged or failed: {wf}");
    assert_eq!(wf["operation"], "deleteContainer");

    let mut storage = HostStoragePort::new(&f.host);
    assert!(get_container(&mut storage, CHILD_ID).unwrap().is_none());
    assert_eq!(pinned_tree_size(&f.host), 3);
}

#[test]
fn followup_401_session_refresh_preserves_server_may_have_committed() {
    let mut f = start_uncached_delete_to_mutation_step(0x41);

    // Concurrently advance the durable pin 2 -> 3 while POST /delete is in flight.
    let concurrent_leaf =
        ctr_manifest_leaf("20000000-0000-4000-8000-0000000000c9", &"c".repeat(64));
    let idx_concurrent = f.fx.append(&concurrent_leaf);
    advance_pin(
        &f.host,
        &f.fx,
        f.fx.at(&f.now_iso)
            .bundle((3, 3), (2, 2), f.now_unix - 8, &[idx_concurrent]),
        &concurrent_leaf,
        (f.now_unix, &f.now_iso),
    );

    // Deliver the delete 200 OK built against captured pin=2 -> schedules /proofs/consistency?first=3&second=4.
    let pending_followup = f.answer_delete(4);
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

fn build_device_states_leaves(fx: &mut TestLog, server: &MockAuthServer) -> Vec<(usize, String)> {
    let mut leaves = Vec::new();
    for link in &server.links {
        let state = &link["state"];
        let art = artifact_from_json(state).unwrap();
        let state_hash = read_artifact(Some(&art), "state", |v| {
            let (st, _) = UserDeviceState::normalize_signed(v)?;
            Ok(encode_lower_hex(&st.hash()?))
        })
        .unwrap()
        .unwrap();
        let leaf = TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
            user_id: state["userId"].as_str().unwrap().to_owned(),
            device_state_version: state["version"].as_u64().unwrap(),
            prev_hash: state["prevStateHash"].as_str().map(str::to_owned),
            state_hash,
            key_epoch: state["keyEpoch"].as_u64().unwrap(),
            user_encryption_key_fingerprint: state["userEncryptionKeyFingerprint"]
                .as_str()
                .unwrap()
                .to_owned(),
        });
        let canon = tearleads_core::keying::canonical_text(leaf.draft()).unwrap();
        let idx = fx.append(&leaf);
        leaves.push((idx, canon));
    }
    leaves
}

fn attach_device_states_proof_from_leaves(
    fx: &TestLog,
    leaves: &[(usize, String)],
    prev_size: usize,
    body: &mut Value,
    now_iso: &str,
    now_unix: u64,
) -> u64 {
    let indices: Vec<usize> = leaves.iter().map(|(i, _)| *i).collect();
    let tree_size = indices.last().map_or(0, |idx| idx + 1);
    let mut bundle = fx.at(now_iso).bundle(
        (tree_size, tree_size),
        (prev_size, prev_size),
        now_unix - 5,
        &indices,
    );
    for (entry, (_, canon)) in bundle.inclusions.iter_mut().zip(leaves.iter()) {
        entry.canonical_leaf_json = Some(canon.clone());
    }
    body["transparencyProof"] = bundle_envelope_json(&bundle);
    u64::try_from(tree_size).unwrap()
}

/// Boots a tablet whose device chain lags behind `server`, installs a
/// transparency manifest, expires its session, and advances `session_renewal`
/// until `GET /auth/device-states/{TEST_USER_ID}` is in flight, then triggers
/// `note_restore` mid-flight.
fn start_session_renewal_to_device_states_then_restore(
    seed: u8,
) -> (MockAuthServer, Install, TestLog, Value, u64) {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone = Install::enroll(&mut server, &keys);
    let mut tablet = Install::enroll(&mut server, &keys);
    let removed = laptop.start_removal(&keys, &phone.row().device_id);
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, removed);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");

    let fx = staging_log(seed, seed.wrapping_add(1));
    tablet
        .state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(trusting(&fx)));

    // Trigger session expiry on a sync crawl HTTP request -> enters session_renewal.
    let _ = crate::test_host::sync_request_crawl_proto(&tablet.host, &mut tablet.state, None, None);
    let step = sync_step_json(&tablet.host, &mut tablet.state);
    let (first_req_id, _, _, _) =
        find_http_effect(&step).unwrap_or_else(|| panic!("expected crawl HTTP request: {step}"));
    let mut status = deliver_http_json(
        &tablet.host,
        &mut tablet.state,
        first_req_id,
        401,
        &json!({ "code": "session_refresh_required", "error": "Session expired" }),
    );
    assert_eq!(status["sessionStanding"], "renewing", "{status}");

    // Drive /auth/challenge and /auth/verify until GET /auth/device-states/{uid} is in flight.
    let mut device_states_req_id = None;
    for _ in 0..8 {
        let req = pending(&status).expect("expected renewal HTTP request");
        if req.url.contains("/auth/device-states/") {
            device_states_req_id = Some(req.id);
            break;
        }
        status = answer_request(
            &tablet.host,
            &mut tablet.state,
            &mut server,
            &status,
            req.id,
        );
    }
    let req_id = device_states_req_id
        .unwrap_or_else(|| panic!("renewal never reached /auth/device-states/: {status}"));

    // Database restore happens while session_renewal's GET /auth/device-states/ is in flight.
    tablet.state.note_restore(&tablet.host);
    (server, tablet, fx, status, req_id)
}

#[test]
fn restore_mid_session_renewal_still_enforces_transparency_proof() {
    // 1. Missing transparencyProof after restore must fail closed (never deliver unverified).
    let (mut server, mut tablet, _fx, status, req_id) =
        start_session_renewal_to_device_states_then_restore(0x55);
    let (http_status, unsigned_body) = serve_request(&mut server, &status, req_id);
    assert_eq!(http_status, 200);
    let after_refusal =
        deliver_http_json(&tablet.host, &mut tablet.state, req_id, 200, &unsigned_body);
    assert!(
        tablet
            .state
            .sync
            .as_ref()
            .unwrap()
            .session_renewal
            .in_flight_workflow_id()
            .is_none(),
        "mid-renewal restore must refuse missing transparencyProof instead of delivering: {after_refusal}"
    );
    assert!(
        !after_refusal
            .to_string()
            .contains("/auth/device-state/keys"),
        "refused renewal must not proceed to /auth/device-state/keys: {after_refusal}"
    );

    // 2. Valid transparencyProof after restore must verify, advance the pin, and proceed.
    let (mut server_ok, mut tablet_ok, mut fx_ok, status_ok, req_id_ok) =
        start_session_renewal_to_device_states_then_restore(0x65);
    let now_ms = tablet_ok.host.now_ms();
    let now_iso = format_epoch_ms_iso(now_ms);
    let (http_status_ok, mut signed_body) = serve_request(&mut server_ok, &status_ok, req_id_ok);
    assert_eq!(http_status_ok, 200);
    let leaves_ok = build_device_states_leaves(&mut fx_ok, &server_ok);
    let expected_tree_size = attach_device_states_proof_from_leaves(
        &fx_ok,
        &leaves_ok,
        0,
        &mut signed_body,
        &now_iso,
        now_ms / 1_000,
    );
    let after_ok = deliver_http_json(
        &tablet_ok.host,
        &mut tablet_ok.state,
        req_id_ok,
        200,
        &signed_body,
    );
    assert!(
        after_ok.to_string().contains("/auth/device-state/keys"),
        "honest proof after mid-renewal restore must proceed to /auth/device-state/keys: {after_ok}"
    );
    assert_eq!(
        pinned_tree_size(&tablet_ok.host),
        expected_tree_size,
        "verified post-restore renewal must commit transparency log pin"
    );
}

#[test]
fn refused_proof_on_committed_remove_device_arms_followup_rotation() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;

    let mut fx = staging_log(0x71, 0x72);
    laptop
        .state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(trusting(&fx)));

    let remove_req = keys.remove_device_req(
        &phone_id,
        Some(PERSONAL_ORG),
        crate::test_host::enrolled_device_actor(),
    );
    let mut status = crate::test_host::proto_status_to_test_json(
        &crate::test_host::remote_auth_proto(&laptop.host, &mut laptop.state, &remove_req),
    );

    let device_leaves = build_device_states_leaves(&mut fx, &server);
    let mut known_size = 0usize;
    let put_req_id = loop {
        let req = pending(&status)
            .unwrap_or_else(|| panic!("expected removeDevice HTTP request; status={status}"));
        if req.method == "PUT" {
            break req.id;
        }
        let (http_status, mut body) = serve_request(&mut server, &status, req.id);
        assert_eq!(http_status, 200);
        if req.url.contains("/auth/device-state") {
            let now_ms = laptop.host.now_ms();
            let now_iso = format_epoch_ms_iso(now_ms);
            known_size = usize::try_from(attach_device_states_proof_from_leaves(
                &fx,
                &device_leaves,
                known_size,
                &mut body,
                &now_iso,
                now_ms / 1_000,
            ))
            .unwrap();
        }
        status = deliver_http_json(&laptop.host, &mut laptop.state, req.id, http_status, &body);
    };

    // Deliver 200 OK to PUT /auth/device-state WITHOUT transparencyProof.
    let (put_status, unsigned_put_body) = serve_request(&mut server, &status, put_req_id);
    assert_eq!(put_status, 200);
    let refused = deliver_http_json(
        &laptop.host,
        &mut laptop.state,
        put_req_id,
        200,
        &unsigned_put_body,
    );
    let wf = &refused["lastWorkflowResult"];
    assert_eq!(wf["ok"], false, "{wf}");
    assert_eq!(wf["operation"], "removeDevice", "{wf}");
    assert_eq!(wf["errorCode"], "transparency_proof_refused", "{wf}");
    assert_eq!(wf["serverMayHaveCommitted"], true, "{wf}");

    let rt = laptop.state.sync.as_ref().unwrap();
    assert!(
        rt.personal_org_rotation
            .due_at_ms_for(Some(TEST_USER_ID), true)
            .is_some(),
        "committed removeDevice with refused transparencyProof must arm personal_org_rotation"
    );
}

#[test]
fn refused_proof_on_mutating_request_clears_prefetched_doc_caches() {
    let mut f = start_uncached_delete_to_mutation_step(0x81);
    {
        let exec = f
            .state
            .sync
            .as_mut()
            .unwrap()
            .executor
            .as_mut()
            .expect("live executor");
        exec.prime_verified_container_projection(CHILD_ID.to_owned(), json!({ "id": CHILD_ID }));
        exec.prime_verified_doc_projection("doc-cached".to_owned(), json!({ "id": "doc-cached" }));
    }

    // Deliver 200 OK to POST /containers/{CHILD_ID}/delete WITHOUT transparencyProof.
    let refused = deliver_http_json(
        &f.host,
        &mut f.state,
        f.delete_req_id,
        200,
        &json!({ "containerId": CHILD_ID, "deleted": true }),
    );
    let wf = &refused["lastWorkflowResult"];
    assert_eq!(wf["ok"], false, "{wf}");
    assert_eq!(wf["operation"], "deleteContainer", "{wf}");
    assert_eq!(wf["errorCode"], "transparency_proof_refused", "{wf}");
    assert_eq!(wf["serverMayHaveCommitted"], true, "{wf}");

    let exec = f.state.sync.as_ref().unwrap().executor.as_ref().unwrap();
    assert!(
        exec.cached_verified_container_projection(CHILD_ID)
            .is_none(),
        "mutating step with refused proof must clear prefetched container projection cache"
    );
    assert!(
        exec.cached_verified_doc_projection("doc-cached").is_none(),
        "mutating step with refused proof must clear prefetched doc projection cache"
    );
}

#[cfg(feature = "dev-services")]
fn attach_created_container_proof(
    fx: &mut TestLog,
    child_id: &str,
    req_body: &Value,
    resp: &mut Value,
    now_iso: &str,
    now_unix: u64,
) -> usize {
    let ctr_mh = resp["container"]["manifestHead"]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let doc_id = resp["metadataDocument"]["id"].as_str().unwrap().to_owned();
    let doc_mh = resp["metadataDocument"]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let sb = &req_body["metadataDocument"]["contentKeyBundle"]["signedBundle"];
    let art = artifact_from_json(sb).unwrap();
    let bh = encode_lower_hex(
        &read_artifact(Some(&art), "signedBundle", document_content_key_bundle_hash)
            .unwrap()
            .unwrap(),
    );
    let idx_ctr = fx.append(&ctr_manifest_leaf(child_id, &ctr_mh));
    let idx_doc = fx.append(&TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: doc_id.clone(),
            organization_id: ORG_ID.to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: doc_mh.clone(),
        },
    ));
    let idx_dek = fx.append(&TransparencyLeaf::DocumentContentKeyBundle(
        DocumentContentKeyBundleLeaf {
            document_id: doc_id,
            organization_id: ORG_ID.to_owned(),
            content_key_epoch: 1,
            prev_hash: None,
            bundle_hash: bh,
            link_set_manifest_hash: doc_mh,
            content_key_commitment: sb["contentKeyCommitment"].as_str().unwrap().to_owned(),
        },
    ));
    resp["transparencyProof"] = bundle_envelope_json(&fx.at(now_iso).bundle(
        (4, 4),
        (1, 1),
        now_unix - 5,
        &[idx_ctr, idx_doc, idx_dek],
    ));
    idx_dek
}

#[cfg(feature = "dev-services")]
#[test]
fn container_create_intent_replay_records_metadata_transparency_coords() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let (now_unix, now_iso) = (host.now_ms() / 1_000, format_epoch_ms_iso(host.now_ms()));
    let mut fx = staging_log(0x91, 0x92);
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(trusting(&fx)));

    upsert_root(&host, &mut state);
    let root_ctr = build_container_fixture_impl(
        &mut HostRng::new(&host),
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &actor,
        None,
    );
    let mut server = SeedSyncServer::default();
    let mut root_bundles = std::collections::BTreeMap::new();
    root_bundles.insert(root_ctr.manifest_hash.clone(), root_ctr.bundle.clone());
    server.containers.insert(
        ROOT_ID.to_owned(),
        StoredContainer {
            proj_wire: root_ctr.proj_wire.clone(),
            bundles: root_bundles,
            meta_doc_id: None,
        },
    );

    let child_id = crate::test_host::create_child_id_proto(
        &host,
        &mut state,
        ROOT_ID,
        Some(ORG_ID),
        "TrackedFolder",
        RUNTIME_SEED,
    );

    let step1 = sync_step_json(&host, &mut state);
    let proj_req_id = expect_post(&step1, "/containers/writer-projections/query");
    let idx_root = fx.append(&ctr_manifest_leaf(ROOT_ID, &root_ctr.manifest_hash));
    let mut proj_resp = projection_batch(ORG_ID, &[&root_ctr]);
    proj_resp["transparencyProof"] = leaf_proof(&fx, (1, 0, idx_root), &now_iso, now_unix - 10);

    let step2 = deliver_http_json(&host, &mut state, proj_req_id, 200, &proj_resp);
    let create_req_id = expect_post(&step2, "/containers/with-metadata-document");

    let req_body = decode_send_http_body(&step2);
    let (status, _, mut create_resp) =
        server.handle("POST", "/containers/with-metadata-document", &req_body);
    assert_eq!(status, 201);
    let idx_dek = attach_created_container_proof(
        &mut fx,
        &child_id,
        &req_body,
        &mut create_resp,
        &now_iso,
        now_unix,
    );
    let _done = deliver_http_json(&host, &mut state, create_req_id, status, &create_resp);

    let rows = list_document_verified_attribution(
        &mut HostStoragePort::new(&host),
        tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
        &child_id,
    )
    .unwrap();
    assert!(!rows.is_empty(), "expected verified attribution row");
    assert_eq!(rows[0].transparency.log_id.as_deref(), Some(LOG_ID));
    assert_eq!(rows[0].transparency.tree_size, Some(4));
    assert_eq!(
        rows[0].transparency.leaf_index,
        Some(i64::try_from(idx_dek).unwrap())
    );
}
