//! What was never sent goes with the folder around it that was, and what was never
//! saved stays in a note that is in another folder as well. A folder that is being
//! moved keeps what is in it, before the server or this device knows the signed move.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::typed_places::save_signed_place;

use crate::containers::tests_refused_move_world::listed;
use crate::containers::tests_remote_purge::{CHILD, KEEP, PARENT, PurgeMock, SHARED, TRASH};
use crate::containers::tests_remote_purge_continuation::{LargeTrash, save_in};
use crate::containers::tests_remote_purge_meanwhile::run_with_an_edit;
use crate::containers::tests_remote_purge_placement::{
    HOME, SIGNED_TRASH, engine_with_trash_tree, run_purge, serving, signed_with,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::intents::sync_intent_reconcile::tests::{parent_page, run_parent_crawl};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED};
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::test_host::NativeCallbackHost;

#[path = "tests_remote_purge_hidden.rs"]
mod hidden;

/// The user moves `folder` to `target`, which is not sent yet.
pub(crate) fn move_folder_here(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    folder: &str,
    target: &str,
) {
    let saved_sync = state.sync.take();
    let _ = crate::test_host::move_container_proto(host, state, folder, target).unwrap();
    state.sync = saved_sync;
}

/// A listing shows `folder` in `HOME`. The newest signed head that was read has it in the
/// Trash, and is to be read again. The name of the folder was never read here.
fn list_at_home(host: &NativeCallbackHost, folder: &str) {
    let mut storage = HostStoragePort::new(host);
    save_signed_place(&mut storage, folder, Some(TRASH), "[]").unwrap();
    let items = json!([listed(folder, HOME, "admin")]);
    let page = parent_page(&format!("parent:{HOME}"), &items, &json!([]), &Value::Null);
    let at = "2026-04-08T00:00:00.000Z";
    let _ = run_parent_crawl(&mut storage, Some(HOME), vec![page], at).unwrap();
}

#[test]
fn a_folder_that_a_listing_shows_as_restored_during_a_run_keeps_what_is_left_in_it() {
    let mut trash = LargeTrash::with(0, 3);
    let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, _| {
        list_at_home(host, PARENT);
    });
    assert_eq!(ops.len(), 1, "{ops:?}");
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["keptContainerIds"], json!([CHILD, PARENT]));
    assert!(trash.is_shown("b-doomed-001") && trash.has_folder(CHILD));
}

#[test]
fn an_unsent_document_goes_from_a_folder_in_a_folder_that_were_never_sent() {
    let [outer, inner] = ["b6", "b7"].map(|end| format!("20000000-0000-4000-8000-0000000000{end}"));
    let mut trash = LargeTrash::with(0, 0);
    for (folder, parent) in [(&outer, CHILD), (&inner, outer.as_str())] {
        let input = json!({
            "id": folder, "organizationId": ORG_ID, "parentId": parent, "displayName": "New",
            "effectiveAccessLevel": "admin",
        });
        let _ = call_ok(&trash.host, &mut trash.state, "upsertContainer", &input);
    }
    save_in(&trash.host, &mut trash.state, &inner, "c-unsent", None);
    let (data, ops) = trash.run_with(&Value::Null, None, None);
    assert_eq!(data["keptDocumentCount"], 0, "{ops:?}");
    assert!(!trash.is_shown("c-unsent"));
    let deleted = json!([inner, outer, CHILD, PARENT]);
    assert_eq!(data["deletedContainerIds"], deleted, "{ops:?}");
}

/// Nothing in it needs the server, but a folder around it may have been restored.
#[test]
fn a_folder_that_was_never_sent_stays_in_one_that_may_have_been_restored() {
    const INNER: &str = "20000000-0000-4000-8000-0000000000b8";
    let mut trash = LargeTrash::with(0, 0);
    let input = json!({
        "id": INNER, "organizationId": ORG_ID, "parentId": CHILD, "displayName": "New",
        "effectiveAccessLevel": "admin",
    });
    let _ = call_ok(&trash.host, &mut trash.state, "upsertContainer", &input);
    save_in(&trash.host, &mut trash.state, INNER, "c-unsent", None);
    list_at_home(&trash.host, PARENT);
    let out = crate::test_host::expect_local_purge_ctr(
        crate::test_host::purge_container_res_proto(&trash.host, &mut trash.state, INNER, None)
            .unwrap(),
    );
    assert!(out.deleted_container_ids.is_empty(), "{out:?}");
    assert!(trash.is_shown("c-unsent") && trash.has_folder(INNER));
}

#[test]
fn an_unsent_document_stays_in_its_folder_restored_while_the_server_deletes_the_rest() {
    let mut trash = LargeTrash::with(0, 1);
    save_in(&trash.host, &mut trash.state, CHILD, "a-unsent", None);
    let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, state| {
        move_folder_here(host, state, CHILD, HOME);
    });
    assert_eq!(data["purgedDocumentCount"], 1, "{ops:?}");
    assert!(trash.is_shown("a-unsent") && trash.has_folder(CHILD));
}

#[test]
fn unsaved_text_stays_in_an_open_note_that_is_taken_out_of_the_trash() {
    const TEXT: &str = "Typed, but not saved yet";
    // SHARED is in a folder in the Trash and in KEEP.
    let (host, mut state, actor) = engine_with_trash_tree();
    let saved_sync = state.sync.take();
    let _ = crate::test_host::open_session_proto(
        &host,
        &mut state,
        &crate::test_host::open_session_req("l-shared", RUNTIME_SEED, None, false),
    );
    let _ = crate::test_host::apply_session_edit_proto(
        &host,
        &mut state,
        "l-shared",
        crate::test_host::set_text_edit(TEXT),
        tearleads_proto::engine::v1::DocumentSessionCommitMode::StageOnly,
    );
    state.sync = saved_sync;

    let projs = signed_with(&host, &actor, SIGNED_TRASH, &[]);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        shared_proj: &projs.shared_proj,
        ..serving(&projs, &proof)
    };
    let (result, ops) = run_purge(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
        &mock,
    );
    assert_eq!(
        crate::test_host::parse_workflow_data_json(&result)["unlinkedDocumentCount"],
        1,
        "{result:?}"
    );
    let is_unlink = |op: &String| op.starts_with("UNLINK:") && op.contains(SHARED);
    assert!(ops.iter().any(is_unlink), "{ops:?}");

    let flushed = crate::test_host::apply_session_action_proto(
        &host,
        &mut state,
        "l-shared",
        tearleads_proto::engine::v1::DocumentSessionAction::Flush,
    );
    assert_eq!(flushed.persisted, Some(true));
    assert_eq!(flushed.container_id.as_deref(), Some(KEEP));
    let note = crate::test_host::read_document_proto(&host, &mut state, "l-shared").unwrap();
    assert_eq!(note.text, TEXT);
}
