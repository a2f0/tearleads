//! What the server refuses, or this device moves, during a run stays, and the run
//! goes on with the rest.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};

use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_mutations::ROOT_ID;
use crate::tests_remote_purge::{CHILD, Meanwhile, PARENT, SHARED, TRASH};
use crate::tests_remote_purge_continuation::{LargeTrash, doomed_id, move_home, save_in};
use crate::tests_remote_purge_placement::HOME;

#[test]
fn a_refused_unlink_or_folder_deletion_does_not_stop_the_rest() {
    let mut trash = LargeTrash::with(0, 1);
    trash.shared_is_linked = true;
    let (data, ops) = trash.run_with(&Value::Null, Some(SHARED), None);
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(data["purgedDocumentCount"], 2);
    assert!(ops.iter().any(|op| op.starts_with("UNLINK:")));
    assert!(trash.is_shown("l-shared"));

    let mut trash = LargeTrash::with(0, 0);
    let moved_away = "20000000-0000-4000-8000-0000000000b3";
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        moved_away,
        Some(TRASH),
        "Away",
        None,
    );
    let (data, _) = trash.run_with(&Value::Null, Some(moved_away), None);
    assert_eq!(data["keptContainerIds"], json!([moved_away]));
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
    assert!(trash.has_folder(moved_away));
}

#[test]
fn an_unsent_document_in_a_folder_out_of_reach_is_kept_and_the_rest_goes() {
    let mut trash = LargeTrash::with(0, 1);
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let (data, _) = trash.run_with(&Value::Null, Some(CHILD), None);
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(data["purgedDocumentCount"], 2);
    assert!(trash.is_shown("c-unsent") && !trash.is_shown("b-doomed-000"));
}

/// Puts `HOME` outside the Trash, and empties the Trash while the user does
/// `edit` as the server gets the first request for a change below `path`.
fn run_with_an_edit(
    trash: &mut LargeTrash,
    path: &str,
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (Value, Vec<String>) {
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        HOME,
        Some(ROOT_ID),
        "Home",
        None,
    );
    let first = Cell::new(true);
    let once: &Meanwhile<'_> = &|host, state, url| {
        if url.contains(path) && first.replace(false) {
            edit(host, state);
        }
    };
    trash.run_with(&Value::Null, None, Some(once))
}

#[test]
fn what_this_device_takes_out_during_a_run_is_kept_and_the_run_goes_on() {
    let mut trash = LargeTrash::with(0, 3);
    let (data, ops) = run_with_an_edit(&mut trash, "/documents/", |host, state| {
        // Too late for the first, which the server is deleting, and not for the next.
        move_home(host, state, "b-doomed-000");
        move_home(host, state, "b-doomed-001");
    });
    let purged = |n| format!("PURGE:https://api.example/documents/{}/purge", doomed_id(n));
    assert_eq!(ops[..2], [purged(0), purged(2)]);
    assert_eq!(data["purgedDocumentCount"], 3);
    assert_eq!(data["keptDocumentCount"], 1);
    assert!(trash.is_shown("b-doomed-001") && !trash.is_shown("b-doomed-000"));
}

#[test]
fn a_folder_that_this_device_restores_during_a_run_keeps_what_is_left_in_it() {
    let mut trash = LargeTrash::with(0, 3);
    trash.shared_is_linked = true;
    let (data, ops) = run_with_an_edit(&mut trash, "/documents/", |host, state| {
        upsert_synced_ctr(host, state, PARENT, Some(HOME), "Parent", None);
    });
    assert_eq!(ops.len(), 1, "{ops:?}");
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["unlinkedDocumentCount"], 0);
    assert_eq!(data["keptDocumentCount"], 4);
    assert_eq!(data["keptContainerIds"], json!([CHILD, PARENT]));
    assert!(trash.is_shown("b-doomed-001") && trash.is_shown("l-shared"));
}

#[test]
fn a_folder_restored_while_another_is_deleted_is_kept() {
    let mut trash = LargeTrash::with(0, 0);
    let (data, _) = run_with_an_edit(&mut trash, "/containers/", |host, state| {
        // Too late for the first, which the server is deleting.
        for folder in [CHILD, PARENT] {
            upsert_synced_ctr(host, state, folder, Some(HOME), "Restored", None);
        }
    });
    assert_eq!(data["deletedContainerIds"], json!([CHILD]));
    assert_eq!(data["keptContainerIds"], json!([PARENT]));
    assert!(trash.has_folder(PARENT) && !trash.has_folder(CHILD));
}
