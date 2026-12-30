//! A note that a backup calls new, although the server has it already.

use serde_json::json;
use tearleads_client::repos::documents::{
    get_document, get_document_projection, record_document_create_target,
};
use tearleads_client::repos::intents::{LocalIntentLane, list_all_local_intents};
use tearleads_engine::backup::database::{read_backup_database, restore_backup_database};

use super::{
    HostStoragePort, NativeCallbackHost, ORG_ID, ROOT_ID, assert_adopted, call_ok,
    deliver_http_json, drive_conflicted_doc_create, find_http_effect, know_founder, seed_local_doc,
    setup_misplaced_own_create, wrap_container_projection_batch,
};
use crate::remote::tests_remote_mutations_fixtures::build_doc_create_ack;

const BIRTH_ID: &str = "20000000-0000-4000-8000-0000000000ab";
const LOCAL_ID: &str = "00000000-0000-4000-8000-0000000000e5";
const SEED: &str = "30000000-0000-4000-8000-000000000095";
const NOW: &str = "2026-04-07T00:00:00.000Z";

fn restore_onto_itself(host: &NativeCallbackHost) {
    let storage = &mut HostStoragePort::new(host);
    let saved = read_backup_database(storage).unwrap();
    let (tables, indexes) = (&saved.tables, &saved.indexes);
    let restored = restore_backup_database(storage, tables, indexes, &[], "peer", 1, NOW);
    assert_eq!(restored.unwrap().dropped_move_count, 0);
    // The device reads the policies again.
    know_founder(host, ORG_ID, "foreign-doc-user");
}

fn is_marked(host: &NativeCallbackHost) -> bool {
    let note = get_document(&mut HostStoragePort::new(host), "documents", LOCAL_ID);
    note.unwrap().unwrap().restored_from_backup
}

/// The note was made in another folder than the one where it waits. Returns the moves that
/// wait after the server has said that it knows the note, and the folder that shows it.
fn adopt_note(is_restored: bool) -> (Vec<LocalIntentLane>, Option<String>) {
    let (host, mut state, doc_id, root_proj, own_birth_proj) =
        setup_misplaced_own_create(BIRTH_ID, LOCAL_ID, SEED);
    let storage = &mut HostStoragePort::new(&host);
    record_document_create_target(storage, "documents", LOCAL_ID, BIRTH_ID).unwrap();
    if is_restored {
        restore_onto_itself(&host);
        seed_local_doc(&host, &mut state, LOCAL_ID, "Typed after the restore");
    }
    assert_eq!(is_marked(&host), is_restored);
    let _ = drive_conflicted_doc_create(
        &host,
        &mut state,
        ROOT_ID,
        &root_proj,
        &own_birth_proj,
        Some(&doc_id),
    );
    assert_adopted(&host, LOCAL_ID, &doc_id);
    assert!(!is_marked(&host));
    let waiting = list_all_local_intents(storage, usize::MAX).unwrap();
    let shown = get_document_projection(storage, LOCAL_ID).unwrap().unwrap();
    (
        waiting.into_iter().map(|intent| intent.lane).collect(),
        shown.container_id,
    )
}

#[test]
fn a_note_that_the_user_moved_before_the_answer_is_moved() {
    let (moves, shown_in) = adopt_note(false);
    assert_eq!(moves, [LocalIntentLane::DocumentPlacement]);
    assert_eq!(shown_in.as_deref(), Some(ROOT_ID));
}

#[test]
fn a_note_that_a_backup_calls_new_stays_where_the_server_has_it() {
    let (moves, shown_in) = adopt_note(true);
    assert_eq!(moves, []);
    assert_eq!(shown_in.as_deref(), Some(BIRTH_ID));
}

/// What the user does with the note then counts, as with any other one.
#[test]
fn a_new_note_out_of_a_backup_is_marked_until_the_server_has_it() {
    let (host, mut state, _, root_proj, _) = setup_misplaced_own_create(BIRTH_ID, LOCAL_ID, SEED);
    restore_onto_itself(&host);
    seed_local_doc(&host, &mut state, LOCAL_ID, "Typed after the restore");
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (id, ..) = find_http_effect(&step).unwrap();
    let folder = wrap_container_projection_batch(&root_proj, ROOT_ID);
    let step = deliver_http_json(&host, &mut state, id, 200, &folder);
    let (id, _, url, body) = find_http_effect(&step).unwrap();
    assert!(url.ends_with("/documents"), "{url}");
    assert!(is_marked(&host));
    let _ = deliver_http_json(&host, &mut state, id, 200, &build_doc_create_ack(&body));
    assert!(!is_marked(&host));
}
