//! A note that is not tied to a document any more can lie in the Trash when the user
//! empties it. Then it goes from the device, and somebody else's document stays. One that
//! is still held for that document is kept at first, with its notice.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::{
    get_document_projection, replace_document_container_links,
};
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use super::bound::{LOCAL_ID, TEXT, bind_note, incidents, stage_attachment, stranger};
use super::listing::{Server, already_exists};
use super::waiting::settle_all;
use super::*;
use crate::containers::tests_remote_purge::{TRASH, purge_proof};
use crate::containers::tests_remote_purge_fixtures::{sign_document_in, sign_document_into_second};
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::start_authed_engine;
use crate::sync::tests_live_sync_fixtures::{ContainerFixture, build_doc_projection_for_container};

/// A folder that others may write to as well. The user has moved it to the Trash.
const DELETED: &str = "20000000-0000-4000-8000-0000000000d5";
const OPENED: &str = "/documents/writer-projections/query";

/// A folder that the stranger may write to like its owner.
fn open_folder(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    owner: &LiveActor,
    id: &str,
    parent: Option<(&str, &ContainerFixture)>,
) -> ContainerFixture {
    let slot = (id == TRASH).then(|| derive_organization_trash_system_slot(ORG_ID));
    let reader = Some(&stranger());
    build_container_fixture_impl(rng, ORG_ID, id, parent, slot.as_deref(), owner, reader)
}

fn show_trash(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let slot = Some(slot.as_str());
    upsert_synced_ctr(host, state, TRASH, Some(ROOT_ID), "Trash", slot);
}

/// A note held for a stranger's document, with a Trash beside it. The server has that
/// document in the user's root folder.
fn note_beside_a_trash() -> (NativeCallbackHost, WasmEngineState, LiveActor, Server) {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    show_trash(&host, &mut state);
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);

    let (mut rng, theirs) = (HostRng::new(&host), stranger());
    let root = open_folder(&mut rng, &actor, ROOT_ID, None);
    let trash = open_folder(&mut rng, &actor, TRASH, Some((ROOT_ID, &root)));
    let folders = vec![
        (ROOT_ID.to_owned(), projection_batch(ORG_ID, &[&root])),
        (TRASH.to_owned(), projection_batch(ORG_ID, &[&root, &trash])),
    ];
    let document = build_doc_projection_for_container(
        &mut rng, ORG_ID, ROOT_ID, &root, None, &doc_id, &theirs,
    );
    let server = Server::new(&doc_id, folders, document.projection);
    (host, state, actor, server)
}

fn move_to_trash(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let to_trash = json!({
        "localId": LOCAL_ID, "targetContainerId": TRASH,
        "addContainerIds": [TRASH], "removeContainerIds": [ROOT_ID],
    });
    let moved = call_ok(host, state, "relinkDocument", &to_trash);
    assert_eq!(moved["changed"], true, "{moved}");
}

/// Empties the Trash. Returns how many documents were deleted and kept, after checking
/// that no request was about the stranger's document.
fn empty_trash(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut Server,
) -> (Value, Value) {
    let before = server.urls.len();
    let mut step = crate::test_host::start_purge_rpc_proto(
        host,
        state,
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
    );
    while step.last_workflow_result.is_none() {
        let req = crate::test_host::find_send_http_effect(&step)
            .expect("a request or the result")
            .clone();
        let body: Value = req
            .body
            .as_deref()
            .map_or(Value::Null, |b| serde_json::from_slice(b).unwrap());
        let (status, answer) = server.answer(&req.url, &body);
        step = crate::test_host::deliver_http_json_proto(
            host,
            state,
            req.request_id,
            status.into(),
            &answer,
        );
    }
    let result = crate::test_host::last_remote_workflow_result(&step).clone();
    assert!(result.ok, "{result:?}");
    while let Some(req) = crate::test_host::find_send_http_effect(&step).cloned() {
        let body: Value = req
            .body
            .as_deref()
            .map_or(Value::Null, |b| serde_json::from_slice(b).unwrap());
        let (status, answer) = server.answer(&req.url, &body);
        step = crate::test_host::deliver_http_json_proto(
            host,
            state,
            req.request_id,
            status.into(),
            &answer,
        );
    }
    server.serve(host, state);
    let asked = &server.urls[before..];
    let is_about_theirs = |url: &String| url.contains(&server.doc_id);
    assert!(!asked.iter().any(is_about_theirs), "{asked:?}");
    let data = crate::test_host::parse_workflow_data_json(&result);
    (
        data["purgedDocumentCount"].clone(),
        data["keptDocumentCount"].clone(),
    )
}

fn shown_in(host: &NativeCallbackHost) -> Option<String> {
    let shown = get_document_projection(&mut HostStoragePort::new(host), LOCAL_ID).unwrap();
    shown.and_then(|note| note.container_id)
}

/// The note is gone with its text and its file, also after a restart and after a listing
/// that names the stranger's document. Its incident stays.
fn assert_gone_for_good(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    server: &mut Server,
    creates: usize,
) {
    let mut state = start_authed_engine(host, actor, false);
    install_credentials_with_extra_signer(host, &mut state, actor, &stranger());
    for folder in [ROOT_ID, TRASH] {
        let crawl = json!({ "containerId": folder });
        let _ = call_ok(host, &mut state, "syncRequestCrawl", &crawl);
        server.serve(host, &mut state);
    }
    for table in [
        "documents",
        "document_projection",
        "document_history_updates",
        "document_pending_attachments",
        "document_attachment_blob_projection",
    ] {
        let sql = format!(r#"SELECT 1 FROM "{table}" WHERE local_id = ?1"#);
        let bindings = vec![SqlValue::Text(LOCAL_ID.to_owned())];
        let left = HostStoragePort::new(host).exec(&SqlQuery { sql, bindings });
        assert_eq!(left.unwrap().rows.len(), 0, "{table}");
    }
    assert_eq!(server.creates, creates, "{:?}", server.urls);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_eq!(incidents(host).len(), 1);
    // The listing was read: the stranger's document is still there, under its own id.
    let doc_id = server.doc_id.clone();
    let theirs = get_document(&mut HostStoragePort::new(host), "documents", &doc_id).unwrap();
    assert!(theirs.is_some(), "{:?}", server.urls);
}

#[test]
fn a_freed_note_in_the_trash_goes_for_good_and_the_strangers_document_stays() {
    for was_refused_again in [false, true] {
        let (host, mut state, actor, mut server) = note_beside_a_trash();
        server.serve(&host, &mut state);
        assert_parked_foreign_doc(&host, LOCAL_ID);
        server.create_status = already_exists();
        move_to_trash(&host, &mut state);
        if was_refused_again {
            server.serve(&host, &mut state);
            assert_parked_foreign_doc(&host, LOCAL_ID);
            assert_eq!(server.creates, 1);
        }
        assert_eq!(shown_in(&host).as_deref(), Some(TRASH));

        let (deleted, kept) = empty_trash(&host, &mut state, &mut server);
        assert_eq!((deleted, kept), (json!(1), json!(0)), "{:?}", server.urls);
        let creates = server.creates;
        assert_gone_for_good(&host, &actor, &mut server, creates);
    }
}

#[test]
fn a_note_still_held_for_a_strangers_document_stays_in_the_trash_with_its_notice_first() {
    let (host, mut state, actor, mut server) = note_beside_a_trash();
    server.create_status = already_exists();
    move_to_trash(&host, &mut state);

    // Nothing has compared the two yet. The server has the document outside the Trash.
    let (deleted, kept) = empty_trash(&host, &mut state, &mut server);
    assert_eq!((deleted, kept), (json!(0), json!(1)), "{:?}", server.urls);
    server.serve(&host, &mut state);
    assert_parked_foreign_doc(&host, LOCAL_ID);
    assert_eq!(shown_in(&host).as_deref(), Some(TRASH));
    let read = crate::test_host::read_document_proto(&host, &mut state, LOCAL_ID).unwrap();
    assert_eq!(read.text, TEXT, "{read:?}");

    // The user has seen the notice and empties the Trash again.
    let (deleted, kept) = empty_trash(&host, &mut state, &mut server);
    assert_eq!((deleted, kept), (json!(1), json!(0)), "{:?}", server.urls);
    let creates = server.creates;
    assert_gone_for_good(&host, &actor, &mut server, creates);
}

/// The note `local_id` in `places`, where the document `doc_id` is signed too: by the
/// stranger, or by the user. They are the deleted folder, or the root folder and the
/// Trash. No pass has compared the two, and none is asked for.
fn note_in_a_deleted_folder(
    local_id: &str,
    doc_id: &str,
    is_theirs: bool,
    places: &[&str],
) -> (NativeCallbackHost, WasmEngineState, Server) {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    show_trash(&host, &mut state);
    if places.contains(&DELETED) {
        upsert_synced_ctr(&host, &mut state, DELETED, Some(TRASH), "Project", None);
    }
    let sync = state.sync.take();
    let note = json!({
        "localId": local_id, "documentId": doc_id, "containerId": places.last(),
        "organizationId": ORG_ID, "documentKind": "note", "title": TEXT, "text": TEXT,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &note);
    state.sync = sync;
    let (mut storage, at) = (HostStoragePort::new(&host), "2026-04-07T00:00:00.000Z");
    replace_document_container_links(&mut storage, doc_id, places, at).unwrap();
    if local_id == LOCAL_ID {
        stage_attachment(&host, local_id);
        settle_all(&host);
    }

    let (mut rng, theirs) = (HostRng::new(&host), stranger());
    let root = open_folder(&mut rng, &actor, ROOT_ID, None);
    let trash = open_folder(&mut rng, &actor, TRASH, Some((ROOT_ID, &root)));
    let deleted = open_folder(&mut rng, &actor, DELETED, Some((TRASH, &trash)));
    let paths: [(&str, &[&ContainerFixture]); 3] = [
        (ROOT_ID, &[&root]),
        (TRASH, &[&root, &trash]),
        (DELETED, &[&root, &trash, &deleted]),
    ];
    let folders = paths.map(|(id, path)| (id.to_owned(), projection_batch(ORG_ID, path)));
    let creator = if is_theirs { &theirs } else { &actor };
    let document = if places == [DELETED] {
        let place = (DELETED, &deleted);
        sign_document_in(&mut rng, ORG_ID, doc_id, place, &[&root, &trash], creator)
    } else {
        let both = [(ROOT_ID, &root), (TRASH, &trash)];
        let signers = (creator, creator);
        sign_document_into_second(&mut rng, (ORG_ID, doc_id), both, signers, true)
    };
    let server = Server::new(doc_id, folders.to_vec(), document);
    (host, state, server)
}

/// Deletes for good with `rpc`, on a server that does all it is asked to. Returns the
/// result and what the server was asked to change.
fn delete_for_good(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut Server,
    rpc: &crate::test_host::PurgeRpc,
) -> (Value, Vec<String>) {
    let mut changes = Vec::new();
    let mut step = crate::test_host::start_purge_rpc_proto(host, state, rpc);
    while step.last_workflow_result.is_none() {
        let req = crate::test_host::find_send_http_effect(&step)
            .expect("a request or the result")
            .clone();
        let body: Value = req
            .body
            .as_deref()
            .map_or(Value::Null, |b| serde_json::from_slice(b).unwrap());
        let (status, answer) = if req.url.ends_with("/purge") {
            (200, purge_proof(&server.document, &server.doc_id, &body))
        } else if req.url.ends_with("/delete") {
            (200, json!({ "deletedAt": "2026-04-07T00:05:01.000Z" }))
        } else if req.url.ends_with("/attachments") {
            (200, json!({ "attachments": [] }))
        } else {
            server.answer(&req.url, &body)
        };
        if ["/purge", "/unlink", "/delete"]
            .iter()
            .any(|it| req.url.ends_with(it))
        {
            changes.push(req.url.rsplit("api.example").next().unwrap().to_owned());
        }
        step = crate::test_host::deliver_http_json_proto(
            host,
            state,
            req.request_id,
            status.into(),
            &answer,
        );
    }
    let result = crate::test_host::last_remote_workflow_result(&step);
    assert!(result.ok, "{rpc:?}: {changes:?} {result:?}");
    let reads = server.urls.iter().filter(|url| url.ends_with(OPENED));
    assert_eq!(reads.count(), 1, "{rpc:?}: {:?}", server.urls);
    (crate::test_host::parse_workflow_data_json(result), changes)
}

/// The two ways to delete the note `local_id` for good.
fn ways_to_delete(local_id: &str, doc_id: &str) -> [crate::test_host::PurgeRpc; 2] {
    [
        crate::test_host::PurgeRpc::empty_trash(TRASH),
        crate::test_host::PurgeRpc::purge_doc(local_id, Some(doc_id)),
    ]
}

/// Deletes a note for good that is held for a stranger's document in `places`. Nothing
/// is changed on the server, and the note is freed and stays with its notice.
fn assert_kept_with_its_notice(rpc: &crate::test_host::PurgeRpc, places: &[&str]) {
    let doc_id = derive_stable_document_id(LOCAL_ID);
    let (host, mut state, mut server) = note_in_a_deleted_folder(LOCAL_ID, &doc_id, true, places);
    let (data, changes) = delete_for_good(&host, &mut state, &mut server, rpc);
    assert_eq!(changes, Vec::<String>::new(), "{rpc:?}: {data}");
    if matches!(rpc, crate::test_host::PurgeRpc::EmptyTrash { .. }) {
        assert_eq!(data["purgedDocumentCount"], 0, "{data}");
        assert_eq!(data["unlinkedDocumentCount"], 0, "{data}");
        assert_eq!(data["keptDocumentCount"], 1, "{data}");
    } else {
        assert_eq!(data["keptDocumentId"], doc_id, "{data}");
    }
    assert_parked_foreign_doc(&host, LOCAL_ID);
    assert_eq!(incidents(&host).len(), 1, "{rpc:?}");
    assert_eq!(
        shown_in(&host).as_deref(),
        places.last().copied(),
        "{rpc:?}"
    );
    let read = crate::test_host::read_document_proto(&host, &mut state, LOCAL_ID).unwrap();
    assert_eq!(read.text, TEXT, "{rpc:?}: {read:?}");
}

#[test]
fn a_note_held_for_a_document_that_a_stranger_signed_in_a_deleted_folder_is_kept() {
    for rpc in ways_to_delete(LOCAL_ID, &derive_stable_document_id(LOCAL_ID)) {
        assert_kept_with_its_notice(&rpc, &[DELETED]);
    }
}

#[test]
fn a_strangers_document_is_not_taken_out_of_the_trash_when_it_lies_elsewhere_too() {
    assert_kept_with_its_notice(
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
        &[ROOT_ID, TRASH],
    );
}

#[test]
fn the_users_own_document_and_one_from_somebody_else_are_deleted_for_good_as_before() {
    let own = derive_stable_document_id(LOCAL_ID);
    let shared = "30000000-0000-4000-8000-0000000000d6";
    for (local_id, doc_id, is_theirs) in [(LOCAL_ID, own.as_str(), false), (shared, shared, true)] {
        for rpc in ways_to_delete(local_id, doc_id) {
            let (host, mut state, mut server) =
                note_in_a_deleted_folder(local_id, doc_id, is_theirs, &[DELETED]);
            let (data, changes) = delete_for_good(&host, &mut state, &mut server, &rpc);
            let purge = format!("/documents/{doc_id}/purge");
            assert_eq!(changes.first(), Some(&purge), "{rpc:?}: {data}");
            let mut storage = HostStoragePort::new(&host);
            let left = get_document_projection(&mut storage, local_id).unwrap();
            assert!(left.is_none(), "{rpc:?}: {left:?}");
            assert_eq!(incidents(&host), Vec::new(), "{rpc:?}");
        }
    }
}
