//! Documents that were made before the root of their organization was known. They
//! have no folder and wait on this device until the page files them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::{DocumentProjectionRecord, get_document_projection};

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::tests_live_sync_fixtures::{call_cmd, call_ok};
use crate::tests_mutations::{ROOT_ID, setup_local_root};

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
