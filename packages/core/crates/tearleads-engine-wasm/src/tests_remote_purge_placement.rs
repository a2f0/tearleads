//! A purge goes by what is signed: what the listings say is in the Trash only
//! says what the user selected.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    get_document_projection, list_document_container_links, replace_document_container_links,
};
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok};
use crate::tests_mutations::ROOT_ID;
use crate::tests_remote_purge::{
    CHILD, KEEP, ONLY, PARENT, PurgeMock, SHARED, TRASH, drive_purge_tape, setup_trash_tree,
};
use crate::tests_remote_purge_fixtures::{TrashPurgeProjections, build_trash_purge_projections};

/// A Trash by its signed slot.
pub(crate) const SIGNED_TRASH: (&str, bool) = (TRASH, true);
/// An ordinary folder that the server lists with the Trash slot.
const LISTED_AS_TRASH: (&str, bool) = (TRASH, false);

pub(crate) fn engine_with_trash_tree() -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, mut state, actor) = setup_authed_engine(true);
    let ids = [TRASH, KEEP, PARENT, CHILD, SHARED, ONLY];
    setup_trash_tree(&host, &mut state, ids);
    (host, state, actor)
}

fn signed_below(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    signed_trash: (&str, bool),
) -> TrashPurgeProjections {
    signed_with(host, actor, signed_trash, &[])
}

/// Like [`signed_below`], with `others` signed in `CHILD` as well.
pub(crate) fn signed_with(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    (signed_trash, has_slot): (&str, bool),
    others: &[String],
) -> TrashPurgeProjections {
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let path = [ROOT_ID, signed_trash, PARENT, CHILD, KEEP];
    let signed_slot = has_slot.then_some(slot.as_str());
    let documents = (SHARED, ONLY, others);
    build_trash_purge_projections(host, ORG_ID, path, documents, (signed_slot, false), actor)
}

fn empty_trash(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mock: &PurgeMock<'_>,
) -> (Value, Vec<String>) {
    let input = json!({ "trashContainerId": TRASH });
    run_purge(host, state, "emptyTrash", &input, mock)
}

pub(crate) fn run_purge(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    command: &str,
    input: &Value,
    mock: &PurgeMock<'_>,
) -> (Value, Vec<String>) {
    let start = call_ok(host, state, command, input)["syncStatus"].clone();
    let (end, ops) = drive_purge_tape(host, state, start, mock);
    (end["lastWorkflowResult"].clone(), ops)
}

/// A server that has signed `SHARED` in `KEEP` only, and `ONLY` in `CHILD`.
pub(crate) fn serving<'a>(
    projs: &'a TrashPurgeProjections,
    proof: &'a RefCell<Option<Value>>,
) -> PurgeMock<'a> {
    PurgeMock {
        proof,
        doc_shared: SHARED,
        doc_only: ONLY,
        shared_proj: &projs.shared_after,
        only_proj: &projs.only_proj,
        others: &projs.others,
        child_ctr_batch: &projs.child_ctr_batch,
        trash_ctr_batch: &projs.trash_ctr_batch,
        keep_ctr_batch: &projs.keep_ctr_batch,
        fail_delete_contains: None,
        gone_delete_contains: None,
        forbidden_contains: None,
        meanwhile: None,
    }
}

/// Empties the Trash while this device shows both documents in `CHILD`, with
/// `local_links` as their local folders, against what the server has signed:
/// `SHARED` in `KEEP`, and `ONLY` in `CHILD` below `signed_trash`.
fn empty_trash_of(
    local_links: [&[&str]; 2],
    signed_trash: (&str, bool),
    gone: Option<&Value>,
) -> (NativeCallbackHost, Value, Vec<String>) {
    let (host, mut state, actor) = engine_with_trash_tree();
    for (did, links) in [SHARED, ONLY].into_iter().zip(local_links) {
        let mut storage = HostStoragePort::new(&host);
        replace_document_container_links(&mut storage, did, links, "2026-04-07T00:00:00.000Z")
            .unwrap();
    }
    let projs = signed_below(&host, &actor, signed_trash);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        only_proj: gone.unwrap_or(&projs.only_proj),
        ..serving(&projs, &proof)
    };
    let (result, ops) = empty_trash(&host, &mut state, &mock);
    assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
    (host, result["data"].clone(), ops)
}

fn local_folders(host: &NativeCallbackHost, document_id: &str) -> Vec<String> {
    list_document_container_links(&mut HostStoragePort::new(host), document_id).unwrap()
}

pub(crate) fn shown_folder(host: &NativeCallbackHost, local_id: &str) -> Option<String> {
    get_document_projection(&mut HostStoragePort::new(host), local_id)
        .unwrap()
        .and_then(|shown| shown.container_id)
}

fn delete_from_trash(folder: &str) -> String {
    format!("DELETE:https://api.example/containers/{folder}?requiredAncestorId={TRASH}")
}

/// The server's unsigned word that it is gone.
pub(crate) fn failing(id_field: &str, id: &str, failure: &Value) -> Value {
    json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{ id_field: id, "failure": failure }],
    })
}

pub(crate) fn not_found(document_id: &str) -> Value {
    let gone = json!({ "status": 404, "code": "document_not_found", "error": "gone" });
    failing("documentId", document_id, &gone)
}

/// The answer for a document that the user may not read.
pub(crate) fn forbidden(document_id: &str) -> Value {
    let refused = json!({ "status": 403, "error": "Forbidden" });
    failing("documentId", document_id, &refused)
}

fn folder_not_found(container_id: &str) -> Value {
    let gone = json!({ "status": 404, "code": "container_not_found", "error": "gone" });
    failing("containerId", container_id, &gone)
}

#[test]
fn a_document_whose_folder_is_reported_gone_does_not_stop_the_rest() {
    let (host, mut state, actor) = engine_with_trash_tree();
    let projs = signed_below(&host, &actor, SIGNED_TRASH);
    let gone_folder = folder_not_found(CHILD);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        shared_proj: &projs.shared_proj,
        child_ctr_batch: &gone_folder,
        ..serving(&projs, &proof)
    };
    let (result, ops) = empty_trash(&host, &mut state, &mock);
    assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
    let purged = format!("PURGE:https://api.example/documents/{ONLY}/purge");
    assert_eq!(ops, [purged]);
    // The unsigned answer alone takes SHARED out of nothing.
    assert_eq!(result["data"]["keptDocumentCount"], 1);
    assert_eq!(local_folders(&host, SHARED), [CHILD, KEEP]);
}

#[test]
fn a_document_only_listed_in_trash_is_kept_while_the_rest_is_purged() {
    // The server lists SHARED in CHILD only; its signed head is in KEEP only.
    let (host, data, ops) = empty_trash_of([&[CHILD], &[CHILD]], SIGNED_TRASH, None);
    assert_eq!(
        ops,
        [
            format!("PURGE:https://api.example/documents/{ONLY}/purge"),
            delete_from_trash(CHILD),
            delete_from_trash(PARENT),
        ]
    );
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(data["keptContainerIds"], json!([]));
    assert_eq!(local_folders(&host, SHARED), [KEEP]);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(KEEP));
}

#[test]
fn a_folder_whose_signed_path_is_not_in_a_signed_trash_keeps_its_documents() {
    let elsewhere = ("20000000-0000-4000-8000-000000000059", true);
    for signed_trash in [elsewhere, LISTED_AS_TRASH] {
        let links: [&[&str]; 2] = [&[CHILD, KEEP], &[CHILD]];
        let (host, data, ops) = empty_trash_of(links, signed_trash, None);
        assert_eq!(ops, Vec::<String>::new());
        assert_eq!(data["purgedDocumentCount"], 0);
        assert_eq!(data["keptDocumentCount"], 1);
        assert_eq!(data["unlinkedDocumentCount"], 1);
        assert_eq!(data["keptContainerIds"], json!([CHILD, PARENT]));
        assert_eq!(local_folders(&host, ONLY), [CHILD]);
    }
}

#[test]
fn a_folder_that_left_the_parent_it_was_selected_under_keeps_its_documents() {
    let (host, mut state, actor) = engine_with_trash_tree();
    // Shown in KEEP, which is not a Trash; its signed parent is another folder.
    upsert_synced_ctr(&host, &mut state, PARENT, Some(KEEP), "Parent", None);
    let projs = signed_below(&host, &actor, SIGNED_TRASH);
    let proof = RefCell::new(None);
    let input = json!({ "containerId": PARENT });
    let mock = serving(&projs, &proof);
    let (result, ops) = run_purge(&host, &mut state, "purgeContainer", &input, &mock);
    assert_eq!(result["ok"], true, "purgeContainer failed: {result}");
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(result["data"]["keptDocumentCount"], 1);
    assert_eq!(result["data"]["keptContainerIds"], json!([CHILD, PARENT]));
    assert_eq!(local_folders(&host, ONLY), [CHILD]);
}

/// Empties a Trash that holds an empty folder and, if `with_unsent`, a document
/// that was never sent: no purge of a signed document vouches for that Trash.
fn empty_trash_of_unsigned_items(
    signed_trash: (&str, bool),
    with_unsent: bool,
) -> (NativeCallbackHost, Value, Vec<String>) {
    let (host, mut state, actor) = setup_authed_engine(true);
    let slot = derive_organization_trash_system_slot(ORG_ID);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(
        &host,
        &mut state,
        TRASH,
        Some(ROOT_ID),
        "Trash",
        Some(&slot),
    );
    upsert_synced_ctr(&host, &mut state, PARENT, Some(TRASH), "Empty", None);
    if with_unsent {
        let saved_sync = state.sync.take();
        let unsent = json!({ "localId": "l-unsent", "containerId": TRASH, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": "never sent" });
        let _ = call_ok(&host, &mut state, "saveDocument", &unsent);
        state.sync = saved_sync;
    }
    let projs = signed_below(&host, &actor, signed_trash);
    let proof = RefCell::new(None);
    let mock = serving(&projs, &proof);
    let (result, ops) = empty_trash(&host, &mut state, &mock);
    assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
    (host, result["data"].clone(), ops)
}

#[test]
fn a_signed_trash_gives_up_its_empty_folders_and_unsent_documents_after_one_read() {
    let (host, data, ops) = empty_trash_of_unsigned_items(SIGNED_TRASH, true);
    assert_eq!(ops, ["READ:trash".to_owned(), delete_from_trash(PARENT)]);
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["deletedContainerIds"], json!([PARENT]));
    assert_eq!(shown_folder(&host, "l-unsent"), None);
}

#[test]
fn a_folder_listed_as_trash_keeps_its_empty_folders_and_unsent_documents() {
    for with_unsent in [false, true] {
        let (host, data, ops) = empty_trash_of_unsigned_items(LISTED_AS_TRASH, with_unsent);
        assert_eq!(ops, ["READ:trash"]);
        assert_eq!(data["keptDocumentCount"], u8::from(with_unsent));
        assert_eq!(data["keptContainerIds"], json!([PARENT]));
        assert_eq!(shown_folder(&host, "l-unsent").is_some(), with_unsent);
        let folder = get_container(&mut HostStoragePort::new(&host), PARENT).unwrap();
        assert!(folder.is_some());
    }
}

#[test]
fn a_folder_inside_a_restored_folder_is_kept_whatever_this_device_cached() {
    const INNER: &str = "20000000-0000-4000-8000-0000000000a1";
    let (host, mut state, actor) = setup_authed_engine(true);
    let slot = derive_organization_trash_system_slot(ORG_ID);
    for (id, parent, system_slot) in [
        (ROOT_ID, None, None),
        (TRASH, Some(ROOT_ID), Some(slot.as_str())),
        (PARENT, Some(TRASH), None),
        (CHILD, Some(PARENT), None),
        (INNER, Some(CHILD), None),
    ] {
        upsert_synced_ctr(&host, &mut state, id, parent, "Folder", system_slot);
    }
    // A device caches the head of a folder that it made or moved itself.
    let cached = json!({ "path": signed_below(&host, &actor, SIGNED_TRASH).child_path });
    let executor = state.sync.as_mut().and_then(|sync| sync.executor.as_mut());
    executor
        .unwrap()
        .prime_verified_container_projection(CHILD.to_owned(), cached);

    // The API would still accept it: INNER is in CHILD wherever CHILD is now.
    let projs = signed_below(&host, &actor, (KEEP, false));
    let proof = RefCell::new(None);
    let input = json!({ "containerId": CHILD });
    let mock = serving(&projs, &proof);
    let (result, ops) = run_purge(&host, &mut state, "purgeContainer", &input, &mock);
    assert_eq!(result["ok"], true, "purgeContainer failed: {result}");
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(result["data"]["keptContainerIds"], json!([INNER, CHILD]));
}

#[test]
fn a_document_that_stays_in_a_selected_folder_is_not_reported_as_taken_out() {
    let (host, mut state, actor) = engine_with_trash_tree();
    let projs = signed_below(&host, &actor, LISTED_AS_TRASH);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        shared_proj: &projs.shared_proj,
        ..serving(&projs, &proof)
    };
    let (result, ops) = empty_trash(&host, &mut state, &mock);
    assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(result["data"]["unlinkedDocumentCount"], 0);
    assert_eq!(result["data"]["keptDocumentCount"], 2);
    assert_eq!(local_folders(&host, SHARED), [CHILD, KEEP]);
}

/// Starts `command`, makes `edit` while it waits for the server, and finishes it.
fn purge_with_a_move_meanwhile(
    (command, input): (&str, &Value),
    signed_trash: (&str, bool),
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (Value, Vec<String>) {
    let (host, mut state, actor) = engine_with_trash_tree();
    upsert_synced_ctr(&host, &mut state, HOME, Some(ROOT_ID), "Home", None);
    show_only_in(&host, PARENT);
    let start = call_ok(&host, &mut state, command, input)["syncStatus"].clone();
    edit(&host, &mut state);
    let projs = signed_below(&host, &actor, signed_trash);
    let proof = RefCell::new(None);
    let (end, ops) = drive_purge_tape(&host, &mut state, start, &serving(&projs, &proof));
    assert_eq!(end["lastWorkflowResult"]["ok"], true, "{command}: {end}");
    (end["lastWorkflowResult"]["data"].clone(), ops)
}

pub(crate) const HOME: &str = "20000000-0000-4000-8000-0000000000a2";

fn show_only_in(host: &NativeCallbackHost, folder: &str) {
    let mut storage = HostStoragePort::new(host);
    let at = "2026-04-07T00:00:00.000Z";
    replace_document_container_links(&mut storage, ONLY, &[folder], at).unwrap();
}

#[test]
fn a_document_is_kept_where_this_and_another_device_moved_it_meanwhile() {
    let input = json!({ "localId": "l-only", "documentId": ONLY });
    let (data, ops) =
        purge_with_a_move_meanwhile(("purgeDocument", &input), SIGNED_TRASH, |host, _| {
            show_only_in(host, CHILD);
        });
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["keptDocumentId"], ONLY);
}

#[test]
fn a_folder_keeps_its_documents_where_this_and_another_device_moved_it_meanwhile() {
    let input = json!({ "containerId": PARENT });
    let (data, ops) =
        purge_with_a_move_meanwhile(("purgeContainer", &input), (HOME, false), |host, state| {
            upsert_synced_ctr(host, state, PARENT, Some(HOME), "Parent", None);
        });
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["purgedDocumentCount"], 0);
}

#[test]
fn a_folder_that_only_this_device_moved_meanwhile_keeps_its_documents() {
    for (selected, kept) in [(PARENT, json!([CHILD, PARENT])), (CHILD, json!([CHILD]))] {
        let input = json!({ "containerId": selected });
        let command = ("purgeContainer", &input);
        let (data, ops) = purge_with_a_move_meanwhile(command, SIGNED_TRASH, |host, state| {
            upsert_synced_ctr(host, state, PARENT, Some(HOME), "Parent", None);
        });
        assert_eq!(ops, Vec::<String>::new());
        assert_eq!(data["purgedDocumentCount"], 0);
        assert_eq!(data["keptContainerIds"], kept);
    }
}

#[test]
fn a_document_shown_elsewhere_is_kept_when_trash_is_its_last_signed_folder() {
    let links: [&[&str]; 2] = [&[CHILD, KEEP], &[CHILD, KEEP]];
    let (host, data, ops) = empty_trash_of(links, SIGNED_TRASH, None);
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(local_folders(&host, ONLY), [CHILD]);
}

#[test]
fn an_unproven_not_found_answer_keeps_the_local_copy() {
    let links: [&[&str]; 2] = [&[CHILD, KEEP], &[CHILD]];
    let (host, data, ops) = empty_trash_of(links, SIGNED_TRASH, Some(&not_found(ONLY)));
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["purgedDocumentCount"], 0);
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));
}

/// Empties the Trash after another device purged `ONLY` and deleted its folder.
/// The proof brings the folders' signed heads; `edit` changes what this device
/// has verified of them before.
fn empty_trash_after_its_folder_is_gone(edit: impl Fn(&mut AccessManifestCheckpoint)) -> Value {
    let (host, mut state, actor) = engine_with_trash_tree();
    let projs = signed_below(&host, &actor, SIGNED_TRASH);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        fail_delete_contains: Some(CHILD),
        ..serving(&projs, &proof)
    };
    // The purge commits; the failure after it undoes the local changes.
    let (result, _) = empty_trash(&host, &mut state, &mock);
    assert_eq!(result["ok"], false);
    if let Some(proof) = proof.borrow_mut().as_mut() {
        proof["authorizingContainerPath"] = json!(projs.child_path);
    }
    for head in &projs.child_path {
        let mut pin = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: head["state"]["containerId"].as_str().unwrap().to_owned(),
            epoch: 1,
            manifest_hash: head["manifestHash"].as_str().unwrap().to_owned(),
            updated_at: "2026-04-07T00:06:00.000Z".to_owned(),
        };
        edit(&mut pin);
        let _ = advance_access_manifest_checkpoint(&mut HostStoragePort::new(&host), &pin).unwrap();
    }
    let gone_folder = folder_not_found(CHILD);
    let gone_document = not_found(ONLY);
    let after = PurgeMock {
        only_proj: &gone_document,
        child_ctr_batch: &gone_folder,
        fail_delete_contains: None,
        ..mock
    };
    let (result, _) = empty_trash(&host, &mut state, &after);
    assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
    let kept = shown_folder(&host, "l-only").is_some();
    assert_eq!(kept, result["data"]["purgedDocumentCount"] == 0);
    result["data"].clone()
}

#[test]
fn a_proof_is_checked_against_the_heads_this_device_verified_once_the_folder_is_gone() {
    let settled = empty_trash_after_its_folder_is_gone(|_| {});
    assert_eq!(settled["purgedDocumentCount"], 1);
    assert_eq!(settled["keptDocumentCount"], 0);

    let newer = |pin: &mut AccessManifestCheckpoint| {
        if pin.object_id == PARENT {
            pin.epoch = 2;
            pin.manifest_hash = "ab".repeat(32);
        }
    };
    let kept = empty_trash_after_its_folder_is_gone(newer);
    assert_eq!(kept["purgedDocumentCount"], 0);
    assert_eq!(kept["keptDocumentCount"], 1);
}
