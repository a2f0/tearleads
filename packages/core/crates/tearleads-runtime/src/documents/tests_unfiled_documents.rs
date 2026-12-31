//! Documents that were made before the root of their organization was known. They
//! have no folder and wait on this device until the page files them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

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
use crate::test_host::{
    NativeCallbackHost, bootstrap_local_root_proto, relink_document_proto, relink_replace_req,
    relink_req,
};

const NOTE: &str = "note-1";
const OTHER_ORG: &str = "99999999-0000-4000-8000-000000000099";

fn save(host: &NativeCallbackHost, state: &mut WasmEngineState, kind: &str, organization_id: &str) {
    let mut note = crate::test_host::save_doc_proto_req(
        NOTE,
        RUNTIME_SEED,
        None,
        Some(organization_id),
        Some(kind),
        Some("note"),
    );
    note.user_id = Some(USER_ID.to_owned());
    let _ = crate::test_host::save_document_proto(host, state, &note);
}

fn file(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    container_id: &str,
) -> Result<tearleads_proto::engine::v1::RelinkDocumentResponse, tearleads_proto::v1::ErrorResponse>
{
    let mut req = relink_req(NOTE);
    req.target_container_id = Some(container_id.to_owned());
    relink_document_proto(host, state, &req)
}

fn local_root(host: &NativeCallbackHost, state: &mut WasmEngineState) -> String {
    bootstrap_local_root_proto(host, state, None, None)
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
    assert!(filed.is_ok(), "{filed:?}");
    assert_eq!(stored(&host).container_id.as_deref(), Some(root.as_str()));
    assert_eq!(stored(&host).organization_id.as_deref(), Some(ORG_ID));
}

#[test]
fn a_document_with_a_folder_does_not_leave_its_organization_for_that_root() {
    let (host, mut state) = setup_local_root();
    save(&host, &mut state, "note", ORG_ID);
    assert!(file(&host, &mut state, ROOT_ID).is_ok());
    let root = local_root(&host, &mut state);
    let refused = relink_document_proto(&host, &mut state, &relink_replace_req(NOTE, None, &root));
    assert!(refused.is_err(), "{refused:?}");
    assert_eq!(stored(&host).container_id.as_deref(), Some(ROOT_ID));
}

#[test]
fn an_uploaded_document_without_a_folder_stays_out_of_that_root() {
    let (host, mut state) = setup_local_root();
    let mut note = crate::test_host::save_doc_proto_req(
        NOTE,
        RUNTIME_SEED,
        None,
        Some(ORG_ID),
        Some("note"),
        Some("note"),
    );
    note.document_id = Some("remote-1".to_owned());
    note.user_id = Some(USER_ID.to_owned());
    let _ = crate::test_host::save_document_proto(&host, &mut state, &note);
    let root = local_root(&host, &mut state);
    let refused = file(&host, &mut state, &root);
    assert!(refused.is_err(), "{refused:?}");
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
    assert!(filed.is_ok(), "{filed:?}");
}
