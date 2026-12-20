//! A note that is not tied to a document any more can lie in the Trash when the user
//! empties it. Then it goes from the device, and somebody else's document stays.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use super::bound::{LOCAL_ID, TEXT, bind_note, incidents, stranger};
use super::listing::{Server, already_exists};
use super::*;
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::tests_child_projection_fixtures::{build_container_fixture_impl, projection_batch};
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::start_authed_engine;
use crate::tests_live_sync_fixtures::build_doc_projection_for_container;
use crate::tests_remote_purge::TRASH;

/// A note held for a stranger's document, with a Trash beside it. The server has that
/// document in the user's root folder.
fn note_beside_a_trash() -> (NativeCallbackHost, WasmEngineState, LiveActor, Server) {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let slot = Some(slot.as_str());
    upsert_synced_ctr(&host, &mut state, TRASH, Some(ROOT_ID), "Trash", slot);
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);

    let (mut rng, theirs) = (HostRng::new(&host), stranger());
    let mut folder = |id: &str, parent, slot| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, parent, slot, &actor, Some(&theirs))
    };
    let root = folder(ROOT_ID, None, None);
    let trash = folder(TRASH, Some((ROOT_ID, &root)), slot);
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
    let input = json!({ "trashContainerId": TRASH });
    let mut step = call_ok(host, state, "emptyTrash", &input)["syncStatus"].clone();
    while step["lastWorkflowResult"].is_null() {
        let (id, _, url, body) = find_http_effect(&step).expect("a request or the result");
        let (status, answer) = server.answer(&url, &body);
        step = deliver_http_json(host, state, id, status, &answer);
    }
    let result = step["lastWorkflowResult"].clone();
    assert_eq!(result["ok"], true, "{result}");
    server.serve_from(host, state, step);
    let asked = &server.urls[before..];
    let is_about_theirs = |url: &String| url.contains(&server.doc_id);
    assert!(!asked.iter().any(is_about_theirs), "{asked:?}");
    let data = &result["data"];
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
    let note = json!({ "localId": LOCAL_ID });
    let read = call_ok(&host, &mut state, "readDocument", &note);
    assert_eq!(read["text"], TEXT, "{read}");

    // The user has seen the notice and empties the Trash again.
    let (deleted, kept) = empty_trash(&host, &mut state, &mut server);
    assert_eq!((deleted, kept), (json!(1), json!(0)), "{:?}", server.urls);
    let creates = server.creates;
    assert_gone_for_good(&host, &actor, &mut server, creates);
}
