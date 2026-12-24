//! A listing hides a note in a folder that others read, and the server lets nobody read
//! the note's head yet. The user does not see the note there, so what they do with it
//! says nothing about those people.

use tearleads_client::repos::documents::{
    replace_document_container_links, update_document_projection_container,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};
use tearleads_client::repos::typed_places::forget_typed_places;

use super::confirm::confirm_place;
use super::*;
use crate::tests_remote_purge_fixtures::sign_document_into_second;

/// Before anything else that happens here.
const EARLIER: &str = "2026-04-01T00:00:00.000Z";

/// Puts the note into `folders`. A listing says that it has left `gone`, if `is_hidden`.
fn show_in(host: &NativeCallbackHost, folders: &[&str], gone: &str, is_hidden: bool) {
    let mut db = HostStoragePort::new(host);
    let id = derive_stable_document_id(LOCAL_ID);
    replace_document_container_links(&mut db, &id, folders, SINCE).unwrap();
    let hold = ContainerDocumentTombstoneHold {
        document_id: id,
        container_id: gone.to_owned(),
        tombstoned_at: EARLIER.to_owned(),
        attempts: 0,
        hidden: is_hidden,
        updated_at: EARLIER.to_owned(),
    };
    save_tombstone_hold(&mut db, &hold).unwrap();
    update_document_projection_container(&mut db, LOCAL_ID, Some(folders[0]), SINCE).unwrap();
}

/// A note that is signed in the user's root, which is private, and in SHARED below it,
/// with nothing left to send.
fn device_with_a_note_in_both() -> (NativeCallbackHost, WasmEngineState, Server) {
    let (host, mut state, actor, other) = setup_foreign_collision_engine();
    let mut rng = HostRng::new(&host);
    let mut folder = |id, parent, reader| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, parent, None, &actor, reader)
    };
    let root = folder(ROOT_ID, None, None);
    let shared = folder(SHARED_ID, Some((ROOT_ID, &root)), Some(&other));
    let id = derive_stable_document_id(LOCAL_ID);
    let both = [(ROOT_ID, &root), (SHARED_ID, &shared)];
    let signers = (&actor, &actor);
    let document = sign_document_into_second(&mut rng, (ORG_ID, &id), both, signers, true);
    let server = Server {
        folders: vec![
            (ROOT_ID, projection_batch(ORG_ID, &[&root])),
            (SHARED_ID, projection_batch(ORG_ID, &[&root, &shared])),
        ],
        document,
        sent: Vec::new(),
        asked: Vec::new(),
    };
    for (id, name) in [(SHARED_ID, "SHARED"), (PLANS_ID, "PLANS")] {
        upsert_synced_ctr(&host, &mut state, id, Some(ROOT_ID), name, None);
    }
    bind_known_note(&host, &mut state);
    (host, state, server)
}

/// The note is in the private root, and has nothing left to send.
fn bind_known_note(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    type_in_a_known_note(host, state, ROOT_ID);
    let mut db = HostStoragePort::new(host);
    let settled = r#"UPDATE "document_history_updates" SET update_id = NULL, origin = 'remote',
                       partial_start_version_vector = NULL, partial_end_version_vector = NULL"#;
    let _ = db
        .exec(&SqlQuery {
            sql: settled.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    forget_typed_places(&mut db, "documents", LOCAL_ID).unwrap();
}

fn type_more(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let note = json!({
        "localId": LOCAL_ID, "documentId": derive_stable_document_id(LOCAL_ID),
        "containerId": ROOT_ID, "organizationId": ORG_ID, "documentKind": "note",
        "title": "diary", "text": "my private text, longer", "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(host, state, "saveDocument", &note);
}

fn relink(host: &NativeCallbackHost, state: &mut WasmEngineState, added: &[&str]) {
    let input = json!({ "localId": LOCAL_ID, "addContainerIds": added });
    let _ = call_ok(host, state, "relinkDocument", &input);
}

/// Moves the note and takes that back, which ends in the folders that it was in before.
fn type_and_take_a_move_back(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    type_more(host, state);
    relink(host, state, &[PLANS_ID]);
    relink(host, state, &[]);
}

/// How often the text or the file is sent, before and after the user agrees with the
/// place that the head names.
fn sent_before_and_after(act: Act, end: &str, is_hidden: bool) -> [usize; 2] {
    let (host, mut state, mut server) = device_with_a_note_in_both();
    show_in(&host, &[ROOT_ID, SHARED_ID], SHARED_ID, is_hidden);
    act(&host, &mut state);
    ask_for_sync(
        &host,
        &mut state,
        LOCAL_ID,
        &derive_stable_document_id(LOCAL_ID),
    );
    let mut count = |state: &mut WasmEngineState| {
        server.sent.clear();
        server.serve(&host, state);
        let is_write = |body: &Value| body["outgoingUpdates"] != json!([]);
        let sent = server.sent.iter();
        let sent = sent.filter(|(url, body)| url.contains(end) && is_write(body));
        sent.count().min(1)
    };
    let before = count(&mut state);
    let path = format!("{SHARED_ID}/{ROOT_ID}//");
    let agreed = confirm_place(&host, &mut state, "documents", LOCAL_ID, &path);
    assert_eq!(agreed, before == 0, "{end}");
    [before, count(&mut state)]
}

#[test]
fn nothing_goes_to_the_readers_of_a_folder_that_hides_the_note() {
    let acts: [(Act, &str); 3] = [
        (type_more, "/sync"),
        (attach_a_file, "/blobs/"),
        (type_and_take_a_move_back, "/sync"),
    ];
    for (act, end) in acts {
        assert_eq!(sent_before_and_after(act, end, true), [0, 1], "{end}");
        // The user saw the note there, so they have agreed.
        assert_eq!(sent_before_and_after(act, end, false)[0], 1, "{end}");
    }
}

/// The user has written for themselves, and then puts the note there.
#[test]
fn a_note_that_the_user_puts_into_the_folder_that_hides_it_goes_there() {
    let put_there: Act = |host, state| {
        type_more(host, state);
        relink(host, state, &[SHARED_ID]);
    };
    assert_eq!(sent_before_and_after(put_there, "/sync", true)[0], 1);
}

/// Everything hides the note, so the user writes in Recovery. Only they can read the
/// folder that its head names.
#[test]
fn what_is_typed_in_recovery_goes_to_the_private_folder_of_the_note() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Private, ROOT_ID);
    bind_known_note(&host, &mut state);
    show_in(&host, &[ROOT_ID], ROOT_ID, true);
    type_more(&host, &mut state);
    ask_for_sync(
        &host,
        &mut state,
        LOCAL_ID,
        &derive_stable_document_id(LOCAL_ID),
    );
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 1);
}
