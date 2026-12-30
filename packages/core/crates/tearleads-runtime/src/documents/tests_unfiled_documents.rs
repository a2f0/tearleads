//! Documents that were made before the root of their organization was known. They
//! have no folder and wait on this device until the page files them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{DocumentProjectionRecord, get_document_projection};

use crate::WasmEngineState;
use crate::auth::tests_session_root::{
    answer_projection, ask_root, replay_answer, root_batch, root_incidents,
};
use crate::backup::tests_session_root_answers::{BOBS_ORG, SHARED, engine_that_lists_bobs_root};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::{ROOT_ID, setup_local_root};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::sync::tests_live_sync_fixtures::{call_cmd, call_ok};
use crate::test_host::NativeCallbackHost;

const NOTE: &str = "note-1";
const OTHER_ORG: &str = "99999999-0000-4000-8000-000000000099";

fn save(host: &NativeCallbackHost, state: &mut WasmEngineState, kind: &str, organization_id: &str) {
    let note = json!({
        "localId": NOTE, "organizationId": organization_id, "documentKind": kind,
        "title": "note", "text": "note", "userId": USER_ID, "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(host, state, "saveDocument", &note);
}

fn file(host: &NativeCallbackHost, state: &mut WasmEngineState, container_id: &str) -> Value {
    let target = json!({ "localId": NOTE, "targetContainerId": container_id });
    call_cmd(host, state, "relinkDocument", &target)
}

fn local_root(host: &NativeCallbackHost, state: &mut WasmEngineState) -> String {
    let root = call_ok(host, state, "bootstrapLocalRootContainer", &json!({}));
    root["containerId"].as_str().unwrap().to_owned()
}

fn stored(host: &NativeCallbackHost) -> DocumentProjectionRecord {
    get_document_projection(&mut HostStoragePort::new(host), NOTE)
        .unwrap()
        .unwrap()
}

#[test]
fn a_document_without_a_folder_goes_into_the_root_of_this_device() {
    let (host, mut state) = setup_local_root();
    save(&host, &mut state, "note", ORG_ID);
    let root = local_root(&host, &mut state);
    let filed = file(&host, &mut state, &root);
    assert_eq!(filed["ok"], true, "{filed}");
    assert_eq!(stored(&host).container_id.as_deref(), Some(root.as_str()));
    assert_eq!(stored(&host).organization_id.as_deref(), Some(ORG_ID));
}

#[test]
fn a_document_with_a_folder_does_not_leave_its_organization_for_that_root() {
    let (host, mut state) = setup_local_root();
    save(&host, &mut state, "note", ORG_ID);
    assert_eq!(file(&host, &mut state, ROOT_ID)["ok"], true);
    let root = local_root(&host, &mut state);
    let target = json!({
        "localId": NOTE, "targetContainerId": root, "replaceLinkedContainers": true,
    });
    let refused = call_cmd(&host, &mut state, "relinkDocument", &target);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(stored(&host).container_id.as_deref(), Some(ROOT_ID));
}

#[test]
fn an_uploaded_document_without_a_folder_stays_out_of_that_root() {
    let (host, mut state) = setup_local_root();
    let note = json!({
        "localId": NOTE, "documentId": "remote-1", "organizationId": ORG_ID,
        "documentKind": "note", "title": "note", "text": "note", "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &note);
    let root = local_root(&host, &mut state);
    let refused = file(&host, &mut state, &root);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(stored(&host).container_id, None);
}

/// After a restart nothing says which root is the user's own, so the local one is
/// tried on Bob's, which the user did not sign. Notes for Bob still need that root.
#[test]
fn a_root_that_does_not_take_the_local_one_is_still_verified() {
    let (host, mut state, founder) = engine_that_lists_bobs_root(BOBS_ORG);
    let local = local_root(&host, &mut state);
    let batch = root_batch(&host, BOBS_ORG, SHARED, &founder);
    let next = replay_answer(&host, &mut state, 200, &batch);
    assert_eq!(ask_root(&host, BOBS_ORG, None).root_container_id, None);
    let _ = answer_projection(&host, &mut state, &next, 200, &batch);

    let root = ask_root(&host, BOBS_ORG, None).root_container_id;
    assert_eq!(root.as_deref(), Some(SHARED));
    let kept = get_container(&mut HostStoragePort::new(&host), &local).unwrap();
    assert!(kept.is_some(), "the local root waits for the user's own");
    assert_eq!(root_incidents(&host).len(), 0);
}

/// The user looks at another organization and gives the note another kind.
#[test]
fn a_save_without_a_folder_keeps_the_organization_of_the_document() {
    let (host, mut state) = setup_local_root();
    save(&host, &mut state, "note", ORG_ID);
    save(&host, &mut state, "contact", OTHER_ORG);
    assert_eq!(stored(&host).organization_id.as_deref(), Some(ORG_ID));
    assert_eq!(stored(&host).container_id, None);
    let filed = file(&host, &mut state, ROOT_ID);
    assert_eq!(filed["ok"], true, "{filed}");
}
