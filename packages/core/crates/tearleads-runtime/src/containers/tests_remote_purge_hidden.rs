//! A note is deleted for good only where this device shows it and its signed head has it.
//! One that a listing hides there is in Recovery for the user, who has not chosen it.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    replace_document_container_links, update_document_projection_container,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};

use crate::containers::tests_remote_purge::{CHILD, Meanwhile, ONLY, PARENT, PurgeMock, TRASH};
use crate::containers::tests_remote_purge_continuation::{LargeTrash, doomed_id, move_home};
use crate::containers::tests_remote_purge_meanwhile::{add_home, run_with_an_edit};
use crate::containers::tests_remote_purge_placement::{
    SIGNED_TRASH, engine_with_trash_tree, run_purge, serving, shown_folder, signed_with,
};
use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync_fixtures::call_cmd;
use crate::test_host::NativeCallbackHost;

/// Before what the user does, and while the server answers it.
const EARLIER: &str = "2026-04-01T00:00:00.000Z";
const MEANWHILE: &str = "2026-04-07T00:01:00.000Z";

/// A listing says that the note has left `CHILD`, and its head was not read since.
fn hide(host: &NativeCallbackHost, [local_id, document_id]: [&str; 2], at: &str) {
    let mut db = HostStoragePort::new(host);
    let folder = CHILD;
    let hold = ContainerDocumentTombstoneHold {
        document_id: document_id.to_owned(),
        container_id: folder.to_owned(),
        tombstoned_at: at.to_owned(),
        attempts: 0,
        hidden: true,
        updated_at: at.to_owned(),
    };
    save_tombstone_hold(&mut db, &hold).unwrap();
    update_document_projection_container(&mut db, local_id, Some(folder), at).unwrap();
}

/// Whether the note is in Recovery, with the edit that it still has to send.
fn is_in_recovery(host: &NativeCallbackHost, local_id: &str) -> bool {
    let unsent = HostStoragePort::new(host).exec(&SqlQuery {
        sql: r#"SELECT 1 FROM "documents" d JOIN "document_history_updates" u
                  ON u.local_id = d.local_id AND u.update_id IS NOT NULL
                WHERE d.local_id = ?1 AND d.effective_access_level = 'admin'"#
            .to_owned(),
        bindings: vec![SqlValue::Text(local_id.to_owned())],
    });
    shown_folder(host, local_id).is_none() && unsent.unwrap().rows.len() == 1
}

/// The server refuses to delete a folder that has a note in it, and the user is told that
/// something is left. If it takes the folder all the same, the note stays here.
#[test]
fn emptying_the_trash_spares_a_note_that_is_hidden_there() {
    for refused in [Some(CHILD), None] {
        let mut trash = LargeTrash::with(0, 2);
        hide(&trash.host, ["b-doomed-000", &doomed_id(0)], EARLIER);
        let (data, ops) = trash.run_with(&Value::Null, refused, None);
        assert!(!ops.iter().any(|op| op.contains(&doomed_id(0))), "{ops:?}");
        assert_eq!(data["purgedDocumentCount"], 2);
        assert!(is_in_recovery(&trash.host, "b-doomed-000"));
        let [kept, deleted] = if refused.is_some() {
            [json!([CHILD, PARENT]), json!([])]
        } else {
            [json!([]), json!([CHILD, PARENT])]
        };
        assert_eq!(data["keptContainerIds"], kept);
        assert_eq!(data["deletedContainerIds"], deleted);
        assert_eq!(trash.has_folder(CHILD), refused.is_some());
    }
}

#[test]
fn deleting_a_folder_spares_a_note_that_is_hidden_in_it() {
    let mut trash = LargeTrash::with(0, 2);
    hide(&trash.host, ["b-doomed-000", &doomed_id(0)], EARLIER);
    let (data, ops) = trash.delete_folder("purgeContainer", PARENT, None);
    assert!(!ops.iter().any(|op| op.contains(&doomed_id(0))), "{ops:?}");
    assert_eq!(data["purgedDocumentCount"], 2);
    assert!(is_in_recovery(&trash.host, "b-doomed-000"));
}

/// Nothing in the folder is shown, so it can go, and the server checks that it is empty.
#[test]
fn a_folder_that_only_hides_a_note_can_be_deleted() {
    let mut trash = LargeTrash::with(0, 1);
    add_home(&trash.host, &mut trash.state);
    for (local_id, id) in [("b-doomed-000", doomed_id(0)), ("l-only", ONLY.to_owned())] {
        hide(&trash.host, [local_id, &id], EARLIER);
    }
    let input = json!({ "containerId": CHILD });
    let delete = |trash: &mut LargeTrash| {
        let answer = call_cmd(&trash.host, &mut trash.state, "deleteContainer", &input);
        answer["ok"].clone()
    };
    // It still shows the other note.
    assert_eq!(delete(&mut trash), false);
    move_home(&trash.host, &mut trash.state, "l-shared");
    assert_eq!(delete(&mut trash), true);
}

#[test]
fn a_note_that_is_hidden_while_the_trash_is_emptied_is_kept() {
    let mut trash = LargeTrash::with(0, 3);
    let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, _| {
        // Too late for the first, which the server is deleting, and not for the next.
        for (n, local_id) in ["b-doomed-000", "b-doomed-001"].into_iter().enumerate() {
            hide(host, [local_id, &doomed_id(n)], MEANWHILE);
        }
    });
    let is_purged = |n| ops.iter().any(|op| op.contains(&doomed_id(n)));
    assert_eq!([0, 1, 2].map(is_purged), [true, false, true]);
    assert_eq!(data["purgedDocumentCount"], 3);
    assert_eq!(data["keptDocumentCount"], 1);
    assert!(is_in_recovery(&trash.host, "b-doomed-001"));
    assert_eq!(shown_folder(&trash.host, "b-doomed-000"), None);
}

/// Deletes one note for good that `CHILD` shows, while `edit` changes that as the server
/// gets the request at `path`, or before there is any.
fn purge_one(path: &str, edit: impl Fn(&NativeCallbackHost)) -> (NativeCallbackHost, Value) {
    let (host, mut state, actor) = engine_with_trash_tree();
    add_home(&host, &mut state);
    if path.is_empty() {
        edit(&host);
    }
    let first = Cell::new(!path.is_empty());
    let once: &Meanwhile<'_> = &|host, _, url| {
        if url.contains(path) && first.replace(false) {
            edit(host);
        }
    };
    let projs = signed_with(&host, &actor, SIGNED_TRASH, &[]);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        meanwhile: Some(once),
        ..serving(&projs, &proof)
    };
    let input = json!({ "localId": "l-only", "documentId": ONLY });
    let (result, ops) = run_purge(&host, &mut state, "purgeDocument", &input, &mock);
    assert_eq!(result["ok"], true, "{result}");
    let data = result["data"].clone();
    assert_eq!(ops.is_empty(), data["keptDocumentId"] == ONLY, "{ops:?}");
    (host, data)
}

/// Its head still names the folder in the Trash each time. A read that is made for this
/// after the tombstone answers it, and the note is shown there again.
#[test]
fn one_note_is_deleted_only_if_it_is_still_shown_where_the_user_deletes_it() {
    const HEAD: &str = "/documents/writer-projections/query";
    let (host, data) = purge_one("", |host| hide(host, ["l-only", ONLY], EARLIER));
    assert_eq!(data["keptDocumentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));

    let hide_it = |host: &NativeCallbackHost| hide(host, ["l-only", ONLY], MEANWHILE);
    let (host, data) = purge_one(HEAD, hide_it);
    assert_eq!(data["keptDocumentId"], ONLY);
    assert!(is_in_recovery(&host, "l-only"));

    // Also if the user has put it into another folder besides, which is not sent yet.
    let link_it = |host: &NativeCallbackHost| {
        let mut db = HostStoragePort::new(host);
        replace_document_container_links(&mut db, ONLY, &[CHILD, TRASH], MEANWHILE).unwrap();
    };
    let (host, data) = purge_one(HEAD, link_it);
    assert_eq!(data["keptDocumentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));

    // The server is deleting it already.
    let (host, data) = purge_one("/purge", hide_it);
    assert_eq!(data["documentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only"), None);
    assert!(!is_in_recovery(&host, "l-only"));
}
