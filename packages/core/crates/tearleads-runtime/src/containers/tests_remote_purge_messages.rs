//! Another device can change a folder while this one deletes it, or something in it.
//! The message about that can arrive before the server's answer to the deletion.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use super::*;
use crate::containers::tests_remote_purge::{KEEP, SHARED};
use crate::sync::tests_live_sync_fixtures::call_ok;

fn executor(trash: &LargeTrash) -> &DefaultSyncLaneExecutor {
    let sync = trash.state.sync.as_ref().unwrap();
    sync.executor.as_ref().unwrap()
}

fn holds_folder(trash: &LargeTrash, id: &str) -> bool {
    let held = executor(trash).cached_verified_container_projection(id);
    held.is_some()
}

/// A Trash with empty folders. The device holds the states of the folders returned,
/// because a run read them all and had time to delete one.
fn trash_of_held_folders() -> (LargeTrash, Value, Vec<String>) {
    let (mut trash, ids) = trash_of_empty_folders(3);
    let wait = |host: &NativeCallbackHost, _: &mut WasmEngineState, _: &str| {
        host.advance_ms(16_000);
    };
    let (data, _) = trash.run_with(&Value::Null, None, Some(&wait));
    let held: Vec<String> = ids
        .into_iter()
        .filter(|id| holds_folder(&trash, id))
        .collect();
    assert!(held.len() > 1, "{held:?}");
    (trash, data["continuation"].clone(), held)
}

/// The message that the folders `ids` are not where or what they were.
fn tell_of_change(host: &NativeCallbackHost, state: &mut WasmEngineState, ids: &[String]) {
    let message = json!({ "type": "container_path_changed", "containerIds": ids });
    let frame = json!({ "text": message.to_string() });
    let _ = call_ok(host, state, "syncOnWsFrame", &frame);
}

#[test]
fn a_run_goes_on_if_its_folders_are_changed_before_the_answer() {
    let (mut trash, continuation, held) = trash_of_held_folders();
    let asked = RefCell::new(Vec::new());
    let tell = |host: &NativeCallbackHost, state: &mut WasmEngineState, url: &str| {
        asked.borrow_mut().push(url.to_owned());
        tell_of_change(host, state, &held);
    };
    let (data, _) = trash.run_with(&continuation, None, Some(&tell));
    let asked = asked.into_inner();
    assert!(
        asked.iter().any(|url| url.ends_with("/delete")),
        "{asked:?}"
    );
    assert_eq!(data["keptContainerIds"], json!([]), "{data}");
    assert!(!held.iter().any(|id| trash.has_folder(id)), "{data}");
}

#[test]
fn a_folder_is_deleted_if_it_is_changed_before_the_answer() {
    let (mut trash, _, held) = trash_of_held_folders();
    let tell = |host: &NativeCallbackHost, state: &mut WasmEngineState, _: &str| {
        tell_of_change(host, state, &held);
    };
    let (_, ops) = trash.delete_folder(
        &crate::test_host::PurgeRpc::delete_container(&held[0]),
        Some(&tell),
    );
    assert_eq!(ops.len(), 1, "{ops:?}");
    assert!(!trash.has_folder(&held[0]));
}

/// What the run went by must not pass for the newest state afterwards.
#[test]
fn a_kept_folder_that_was_changed_during_the_run_is_forgotten() {
    let (mut trash, continuation, held) = trash_of_held_folders();
    let kept = held[0].as_str();
    let tell = |host: &NativeCallbackHost, state: &mut WasmEngineState, _: &str| {
        tell_of_change(host, state, &held);
    };
    let (data, _) = trash.run_with(&continuation, Some(kept), Some(&tell));
    assert_eq!(data["keptContainerIds"], json!([kept]), "{data}");
    assert!(!holds_folder(&trash, kept));
}

/// A document in several folders is taken out of one by the state that the device holds.
#[test]
fn a_document_is_taken_out_if_its_folder_is_changed_before_the_answer() {
    let mut trash = LargeTrash::with(0, 0);
    trash.shared_is_linked = true;
    let (data, _) = trash.run_with(&Value::Null, Some(SHARED), None);
    assert_eq!(data["keptDocumentCount"], 1, "{data}");
    let held = executor(&trash).cached_verified_doc_projection(SHARED);
    assert!(held.is_some());
    let folders = [TRASH, PARENT, CHILD, KEEP].map(str::to_owned);
    let tell = |host: &NativeCallbackHost, state: &mut WasmEngineState, _: &str| {
        tell_of_change(host, state, &folders);
    };
    let (data, ops) = trash.run_with(&Value::Null, None, Some(&tell));
    assert!(ops[0].starts_with("UNLINK:"), "{ops:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1, "{data}");
}
