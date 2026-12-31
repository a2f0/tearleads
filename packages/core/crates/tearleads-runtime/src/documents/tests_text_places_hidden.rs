//! A listing hides a note in a folder that others read, and the server lets nobody read
//! the note's head yet. The user does not see the note there, so what they do with it
//! says nothing about those people.

use tearleads_client::repos::documents::{
    replace_document_container_links, update_document_projection_container,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, delete_tombstone_hold, save_tombstone_hold,
};
use tearleads_client::repos::typed_places::forget_typed_places;

use super::confirm::confirm_place;
use super::*;
use crate::containers::tests_remote_purge_fixtures::sign_document_into_second;

/// Before anything else that happens here.
const EARLIER: &str = "2026-04-01T00:00:00.000Z";

fn save_hidden_hold(
    db: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    folder: &str,
    hidden: bool,
) {
    save_tombstone_hold(
        db,
        &ContainerDocumentTombstoneHold {
            document_id: id.to_owned(),
            container_id: folder.to_owned(),
            tombstoned_at: EARLIER.to_owned(),
            attempts: 0,
            hidden,
            updated_at: EARLIER.to_owned(),
        },
    )
    .unwrap();
}

/// Puts the note into `folders`. A listing says that it has left `gone`, if `is_hidden`.
fn show_in(host: &NativeCallbackHost, folders: &[&str], gone: &str, is_hidden: bool) {
    let mut db = HostStoragePort::new(host);
    let id = derive_stable_document_id(LOCAL_ID);
    replace_document_container_links(&mut db, &id, folders, SINCE).unwrap();
    save_hidden_hold(&mut db, &id, gone, is_hidden);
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

fn type_text(host: &NativeCallbackHost, state: &mut WasmEngineState, folder: &str, text: &str) {
    let note = json!({
        "localId": LOCAL_ID, "documentId": derive_stable_document_id(LOCAL_ID),
        "containerId": folder, "organizationId": ORG_ID, "documentKind": "note",
        "title": "diary", "text": text, "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(host, state, "saveDocument", &note);
}

fn type_more(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    type_text(host, state, ROOT_ID, "my private text, longer");
}

fn relink(host: &NativeCallbackHost, state: &mut WasmEngineState, added: &[&str]) {
    let req = crate::test_host::relink_links_req(LOCAL_ID, added, &[]);
    let _ = crate::test_host::relink_document_proto(host, state, &req).unwrap();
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

fn hide_every_folder(host: &NativeCallbackHost, folders: &[&str]) {
    let mut db = HostStoragePort::new(host);
    let id = derive_stable_document_id(LOCAL_ID);
    replace_document_container_links(&mut db, &id, folders, SINCE).unwrap();
    for folder in folders {
        save_hidden_hold(&mut db, &id, folder, true);
    }
    update_document_projection_container(&mut db, LOCAL_ID, None, SINCE).unwrap();
}

fn unhide_folder(host: &NativeCallbackHost, folder: &str) {
    let mut db = HostStoragePort::new(host);
    let id = derive_stable_document_id(LOCAL_ID);
    delete_tombstone_hold(&mut db, &id, folder).unwrap();
    update_document_projection_container(&mut db, LOCAL_ID, Some(folder), SINCE).unwrap();
}

fn type_second_edit(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    type_text(host, state, SHARED_ID, "my private text, second edit");
}

fn queue_additional_file(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    attach_file_in(
        host,
        state,
        SHARED_ID,
        ("slot-2", "blob-2", b"test2"),
        false,
    );
}

fn assert_held_then_confirmed(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut Server,
    end: &str,
    label: &str,
) {
    let held_path = format!("{SHARED_ID}/{ROOT_ID}//");
    ask_for_sync(host, state, LOCAL_ID, &derive_stable_document_id(LOCAL_ID));
    server.serve(host, state);
    let has_write = |server: &Server| {
        server
            .sent
            .iter()
            .any(|(url, body)| url.contains(end) && body["outgoingUpdates"] != json!([]))
    };
    assert!(
        !has_write(server),
        "write must hold before confirm ({label})"
    );
    let pending = crate::test_host::list_pending_writes_proto(host, state, None);
    let actual_path = pending
        .items
        .iter()
        .find_map(|item| item.held_place.as_ref())
        .expect("held place")
        .held_path
        .as_str();
    assert_eq!(actual_path, held_path, "{pending:?}");
    assert!(confirm_place(
        host,
        state,
        "documents",
        LOCAL_ID,
        &held_path
    ));
    server.sent.clear();
    server.serve(host, state);
    assert!(has_write(server), "confirmed write should send ({label})");
}

/// #4314 (`RecordRecoveryPlace`): writing `e1` (text or attachment) while hidden in Recovery,
/// then having a lying listing show the note in `SHARED` and writing `e2` (text or attachment)
/// while `e1` is still unsent, must hold the entire batch for `SHARED`'s readers until the user
/// explicitly confirms the signed path.
#[test]
fn recovery_edit_then_shared_listing_and_second_edit_holds_until_confirmed() {
    let cases: [(Act, Act, &str); 3] = [
        (type_more, type_second_edit, "/sync"),
        (attach_a_file, type_second_edit, "/blobs/"),
        (type_more, queue_additional_file, "/blobs/"),
    ];
    for (first_act, second_act, end) in cases {
        let (host, mut state, mut server) = device_with_a_note_in_both();
        hide_every_folder(&host, &[ROOT_ID, SHARED_ID]);
        first_act(&host, &mut state);
        unhide_folder(&host, SHARED_ID);
        second_act(&host, &mut state);
        assert_held_then_confirmed(&host, &mut state, &mut server, end, end);
    }
}

/// `NarrowOnLaterEdit`: typing `e1` while shown in `SHARED`, then having a lying tombstone
/// hide `SHARED` (leaving only `ROOT` or hiding every folder into Recovery) before typing
/// `e2`, must narrow consent and hold the batch for `SHARED`'s readers until confirmed.
#[test]
fn shared_edit_then_hidden_before_second_edit_holds_until_confirmed() {
    for hide_all_into_recovery in [false, true] {
        let (host, mut state, mut server) = device_with_a_note_in_both();
        show_in(&host, &[ROOT_ID, SHARED_ID], SHARED_ID, false);
        type_more(&host, &mut state);
        if hide_all_into_recovery {
            hide_every_folder(&host, &[ROOT_ID, SHARED_ID]);
        } else {
            show_in(&host, &[ROOT_ID, SHARED_ID], SHARED_ID, true);
        }
        type_second_edit(&host, &mut state);
        let label = format!("recovery={hide_all_into_recovery}");
        assert_held_then_confirmed(&host, &mut state, &mut server, "/sync", &label);
    }
}

/// A local-only note first saved with no folder (Recovery sentinel) and then saved again with
/// a shared `containerId` without `relinkDocument` holds its first upload until confirmed so
/// the earlier unfiled edit cannot silently leave for that folder's readers.
#[test]
fn unfiled_local_note_saved_later_into_shared_folder_holds_until_confirmed() {
    let (host, mut state, mut server) = device_with_a_note_in_both();
    let unfiled = json!({
        "localId": NEW_NOTE, "organizationId": ORG_ID, "documentKind": "note",
        "title": "draft", "text": "unfiled draft", "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &unfiled);
    let filed = json!({
        "localId": NEW_NOTE, "containerId": SHARED_ID, "organizationId": ORG_ID,
        "documentKind": "note", "title": "draft", "text": "unfiled draft, v2",
        "userId": USER_ID, "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &filed);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/documents"), 0);
    let held_path = format!("{SHARED_ID}/{ROOT_ID}//");
    let pending = crate::test_host::list_pending_writes_proto(&host, &mut state, None);
    let actual_path = pending
        .items
        .iter()
        .find_map(|item| item.held_place.as_ref())
        .expect("held place")
        .held_path
        .as_str();
    assert_eq!(actual_path, held_path, "{pending:?}");
    assert!(confirm_place(
        &host,
        &mut state,
        "documents",
        NEW_NOTE,
        &held_path
    ));
    server.sent.clear();
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/documents"), 1);
}
