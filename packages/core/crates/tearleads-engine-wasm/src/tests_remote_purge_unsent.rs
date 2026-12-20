//! What was never sent goes with the folder around it that was.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::ORG_ID;
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_remote_purge::{CHILD, PARENT};
use crate::tests_remote_purge_continuation::{LargeTrash, save_in};
use crate::tests_remote_purge_meanwhile::run_with_an_edit;
use crate::tests_remote_purge_placement::HOME;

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
