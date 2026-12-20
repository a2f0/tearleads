//! What was never sent goes with the folder around it that was, and what was never
//! saved stays in a note that is in another folder as well.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};

use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_remote_purge::{CHILD, KEEP, PARENT, PurgeMock, SHARED, TRASH};
use crate::tests_remote_purge_continuation::{LargeTrash, save_in};
use crate::tests_remote_purge_meanwhile::run_with_an_edit;
use crate::tests_remote_purge_placement::{
    HOME, SIGNED_TRASH, engine_with_trash_tree, run_purge, serving, signed_with,
};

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

#[test]
fn an_unsent_document_stays_in_its_folder_restored_while_the_server_deletes_the_rest() {
    let mut trash = LargeTrash::with(0, 1);
    save_in(&trash.host, &mut trash.state, CHILD, "a-unsent", None);
    let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, state| {
        upsert_synced_ctr(host, state, CHILD, Some(HOME), "Child", None);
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
    let input = json!({ "localId": "l-shared", "runtimePeerSeed": RUNTIME_SEED });
    let _ = call_ok(&host, &mut state, "openDocumentSession", &input);
    let edit = json!({
        "localId": "l-shared", "commitMode": "stageOnly",
        "edit": { "kind": "setText", "text": TEXT },
    });
    let _ = call_ok(&host, &mut state, "applyDocumentSessionEdit", &edit);
    state.sync = saved_sync;

    let projs = signed_with(&host, &actor, SIGNED_TRASH, &[]);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        shared_proj: &projs.shared_proj,
        ..serving(&projs, &proof)
    };
    let input = json!({ "trashContainerId": TRASH });
    let (result, ops) = run_purge(&host, &mut state, "emptyTrash", &input, &mock);
    assert_eq!(result["data"]["unlinkedDocumentCount"], 1, "{result}");
    let is_unlink = |op: &String| op.starts_with("UNLINK:") && op.contains(SHARED);
    assert!(ops.iter().any(is_unlink), "{ops:?}");

    let flush = json!({ "localId": "l-shared", "action": "flush" });
    let flushed = call_ok(&host, &mut state, "applyDocumentSessionEdit", &flush);
    assert_eq!(flushed["persisted"], true);
    assert_eq!(flushed["containerId"], KEEP);
    let input = json!({ "localId": "l-shared" });
    let note = call_ok(&host, &mut state, "readDocument", &input);
    assert_eq!(note["text"], TEXT);
}
