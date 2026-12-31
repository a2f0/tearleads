//! What the server refuses, or this device moves, during a run stays, and the run
//! goes on with the rest.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};

use serde_json::{Value, json};
use tearleads_client::repos::containers::delete_containers_cascade;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_engine::sync::mutations::purge_local_document_rows;

use crate::containers::tests_remote_purge::{
    CHILD, Meanwhile, ONLY, PARENT, PurgeMock, SHARED, TRASH, pin_container_path,
};
use crate::containers::tests_remote_purge_continuation::{
    LargeTrash, doomed_id, kept_id, move_between, move_home, save_in,
};
use crate::containers::tests_remote_purge_placement::{
    HOME, SIGNED_TRASH, engine_with_trash_tree, failing, not_found, purge_with_a_move_meanwhile,
    run_purge, serving, show_only_in, shown_folder, signed_with,
};
use crate::containers::tests_remote_purge_unsent::move_folder_here;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::ORG_ID;
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::test_host::NativeCallbackHost;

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

pub(crate) fn add_home(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    upsert_synced_ctr(host, state, HOME, Some(ROOT_ID), "Home", None);
}

/// A folder that was never sent.
const NEW_FOLDER: &str = "20000000-0000-4000-8000-0000000000b4";

fn put_new_folder_in(host: &NativeCallbackHost, state: &mut WasmEngineState, parent: &str) {
    let input = json!({
        "id": NEW_FOLDER, "organizationId": ORG_ID, "parentId": parent, "displayName": "New",
        "effectiveAccessLevel": "admin",
    });
    let _ = call_ok(host, state, "upsertContainer", &input);
}

/// Puts `HOME` outside the Trash, and empties the Trash while the user does
/// `edit` as the server gets the first request at `path`.
pub(crate) fn run_with_an_edit(
    trash: &mut LargeTrash,
    path: &str,
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (Value, Vec<String>) {
    add_home(&trash.host, &mut trash.state);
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
    let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, state| {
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
    let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, state| {
        move_folder_here(host, state, PARENT, HOME);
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
    let (data, _) = run_with_an_edit(
        &mut trash,
        &format!("/containers/{CHILD}"),
        |host, state| {
            // Too late for the first, which the server is deleting.
            for folder in [CHILD, PARENT] {
                move_folder_here(host, state, folder, HOME);
            }
        },
    );
    assert_eq!(data["deletedContainerIds"], json!([CHILD]));
    assert_eq!(data["keptContainerIds"], json!([PARENT]));
    assert!(trash.has_folder(PARENT) && !trash.has_folder(CHILD));
}

#[test]
fn what_this_device_takes_out_while_its_folder_is_checked_is_kept() {
    const FOLDER_READ: &str = "/containers/writer-projections/query";
    let mut trash = LargeTrash::with(0, 0);
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let (data, _) = run_with_an_edit(&mut trash, FOLDER_READ, |host, state| {
        move_home(host, state, "c-unsent");
    });
    assert_eq!(data["keptDocumentCount"], 1);
    assert!(trash.is_shown("c-unsent") && !trash.is_shown("l-only"));

    // Only its local rows would go if it has just been sent.
    let mut trash = LargeTrash::with(0, 0);
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let (data, _) = run_with_an_edit(&mut trash, FOLDER_READ, |host, state| {
        purge_local_document_rows(&mut HostStoragePort::new(host), "c-unsent").unwrap();
        save_in(host, state, CHILD, "c-unsent", Some(&doomed_id(0)));
    });
    assert_eq!(data["keptDocumentCount"], 1);
    assert!(trash.is_shown("c-unsent"));

    // Only folders are left, and one read tells whether they are still in the Trash.
    let mut trash = LargeTrash::with(0, 0);
    add_home(&trash.host, &mut trash.state);
    for local_id in ["l-only", "l-shared"] {
        move_home(&trash.host, &mut trash.state, local_id);
    }
    let (data, _) = run_with_an_edit(&mut trash, FOLDER_READ, |host, state| {
        move_folder_here(host, state, PARENT, HOME);
    });
    assert_eq!(data["deletedContainerIds"], json!([]));
    assert_eq!(data["keptContainerIds"], json!([CHILD, PARENT]));
}

#[test]
fn a_checked_folder_that_is_gone_here_later_does_not_end_the_run() {
    let mut trash = LargeTrash::with(0, 1);
    save_in(&trash.host, &mut trash.state, CHILD, "a-unsent", None);
    let (data, _) = run_with_an_edit(&mut trash, "/purge", |host, _| {
        delete_containers_cascade(&mut HostStoragePort::new(host), &[CHILD]).unwrap();
    });
    // Only the one that the server was deleting goes: the others are in no folder
    // that this device still shows, also the first, which takes no request.
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["keptDocumentCount"], 3);
    assert_eq!(data["deletedContainerIds"], json!([PARENT]));
}

#[test]
fn a_missing_second_factor_is_reported_and_not_taken_for_a_kept_document() {
    let mut trash = LargeTrash::with(1, 1);
    let refused = json!({
        "status": 403, "code": "organization_two_factor_required", "error": "Turn it on",
    });
    trash.others[kept_id(0)] = failing("documentId", &kept_id(0), &refused);
    let (result, ops) = trash.result_with(&Value::Null, None, None);
    assert!(!result.ok);
    assert!(
        result
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("Turn it on"),
        "{result:?}"
    );
    assert_eq!(ops, Vec::<String>::new());
}

#[test]
fn a_folder_that_is_filled_or_gone_here_while_the_server_deletes_does_not_end_the_run() {
    let mut trash = LargeTrash::with(0, 1);
    let at_child = format!("/containers/{CHILD}");
    let (data, _) = run_with_an_edit(&mut trash, &at_child, |host, state| {
        save_in(host, state, CHILD, "late", None);
    });
    assert_eq!(data["purgedDocumentCount"], 2);
    assert_eq!(data["keptContainerIds"], json!([CHILD, PARENT]));
    assert!(trash.is_shown("late") && trash.has_folder(CHILD));

    // The sync of this device can hear of its own deletion before the run ends.
    let mut trash = LargeTrash::with(0, 1);
    let at_parent = format!("/containers/{PARENT}");
    let (data, _) = run_with_an_edit(&mut trash, &at_parent, |host, _| {
        delete_containers_cascade(&mut HostStoragePort::new(host), &[CHILD]).unwrap();
    });
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
    assert!(!trash.is_shown("b-doomed-000") && !trash.has_folder(PARENT));
}

#[test]
fn a_document_that_goes_here_during_its_turn_is_not_reported_as_kept() {
    // While its head is read, or the folder of one that was never sent.
    let head = "/documents/writer-projections/query";
    for (local_id, path) in [("b-doomed-000", head), ("a-unsent", "/containers/")] {
        let mut trash = LargeTrash::with(0, 1);
        save_in(&trash.host, &mut trash.state, CHILD, "a-unsent", None);
        let (data, ops) = run_with_an_edit(&mut trash, path, |host, _| {
            purge_local_document_rows(&mut HostStoragePort::new(host), local_id).unwrap();
        });
        assert_eq!(data["keptDocumentCount"], 0, "{local_id}: {ops:?}");
        assert_eq!(data["purgedDocumentCount"], 2, "{local_id}: {ops:?}");
        assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
    }
}

#[test]
fn a_new_folder_that_is_sent_during_a_run_does_not_end_it() {
    // Only the folder around the new one was checked for what was never sent in it.
    let deleted = json!([NEW_FOLDER, CHILD, PARENT]);
    for (holds_document, deleted) in [(false, deleted), (true, json!([]))] {
        let mut trash = LargeTrash::with(0, 0);
        put_new_folder_in(&trash.host, &mut trash.state, CHILD);
        if holds_document {
            save_in(&trash.host, &mut trash.state, NEW_FOLDER, "c-unsent", None);
        }
        let (data, ops) = run_with_an_edit(&mut trash, "/purge", |host, state| {
            upsert_synced_ctr(host, state, NEW_FOLDER, Some(CHILD), "New", None);
        });
        assert_eq!(data["purgedDocumentCount"], 1);
        assert_eq!(data["keptDocumentCount"], u64::from(holds_document));
        assert_eq!(data["deletedContainerIds"], deleted, "{ops:?}");
    }
}

#[test]
fn a_forged_proof_keeps_the_document_and_is_recorded_as_in_its_own_sync() {
    let (host, mut state, actor) = engine_with_trash_tree();
    let projs = signed_with(&host, &actor, SIGNED_TRASH, &[]);
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        fail_delete_contains: Some(CHILD),
        ..serving(&projs, &proof)
    };
    let rpc = crate::test_host::PurgeRpc::empty_trash(TRASH);
    // The purge commits; the failure after it undoes the local changes.
    let (result, _) = run_purge(&host, &mut state, &rpc, &mock);
    assert!(!result.ok);
    pin_container_path(&host, &projs.child_path);
    if let Some(proof) = proof.borrow_mut().as_mut() {
        proof["purgeEvent"]["event"]["signedAt"] = json!("2026-04-07T00:05:09.000Z");
    }
    let gone = not_found(ONLY);
    let after = PurgeMock {
        only_proj: &gone,
        fail_delete_contains: None,
        ..mock
    };
    let (result, _) = run_purge(&host, &mut state, &rpc, &after);
    assert!(result.ok, "emptyTrash failed: {result:?}");
    assert_eq!(
        crate::test_host::parse_workflow_data_json(&result)["keptDocumentCount"],
        1
    );
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));
    let incidents = list_security_incidents(&mut HostStoragePort::new(&host), 10).unwrap();
    let recorded: Vec<_> = incidents
        .iter()
        .map(|incident| (incident.operation.as_str(), incident.object_id.as_deref()))
        .collect();
    assert_eq!(recorded, [("document.deletion", Some(ONLY))]);
}

#[test]
fn a_folder_outside_the_trash_goes_with_a_folder_in_it_that_was_never_sent() {
    let mut trash = LargeTrash::with(0, 0);
    add_home(&trash.host, &mut trash.state);
    let emptied = "20000000-0000-4000-8000-0000000000b5";
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        emptied,
        Some(HOME),
        "Emptied",
        None,
    );
    put_new_folder_in(&trash.host, &mut trash.state, emptied);
    let (data, ops) =
        trash.delete_folder(&crate::test_host::PurgeRpc::purge_container(emptied), None);
    assert_eq!(data["deletedContainerIds"], json!([NEW_FOLDER, emptied]));
    assert_eq!(ops.len(), 1, "{ops:?}");
}

#[test]
fn what_was_never_sent_and_is_restored_while_the_server_deletes_the_rest_is_kept() {
    // No request deletes it, so it can be restored until the last answer is in.
    let mut trash = LargeTrash::with(0, 0);
    add_home(&trash.host, &mut trash.state);
    for local_id in ["l-only", "l-shared"] {
        move_home(&trash.host, &mut trash.state, local_id);
    }
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let at_child = format!("/containers/{CHILD}");
    let (data, _) = run_with_an_edit(&mut trash, &at_child, |host, state| {
        move_home(host, state, "c-unsent");
    });
    assert!(trash.is_shown("c-unsent"));
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));

    let mut trash = LargeTrash::with(0, 0);
    put_new_folder_in(&trash.host, &mut trash.state, CHILD);
    let (data, _) = run_with_an_edit(&mut trash, &at_child, |host, state| {
        put_new_folder_in(host, state, HOME);
    });
    assert!(trash.has_folder(NEW_FOLDER));
    assert_eq!(data["keptContainerIds"], json!([NEW_FOLDER]));
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
}

#[test]
fn what_is_sent_while_the_server_deletes_the_rest_is_not_only_removed_here() {
    let at_child = format!("/containers/{CHILD}");
    let mut trash = LargeTrash::with(0, 0);
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let (data, _) = run_with_an_edit(&mut trash, &at_child, |host, state| {
        purge_local_document_rows(&mut HostStoragePort::new(host), "c-unsent").unwrap();
        save_in(host, state, CHILD, "c-unsent", Some(&doomed_id(0)));
    });
    assert_eq!(data["keptDocumentCount"], 1);
    assert!(trash.is_shown("c-unsent") && trash.has_folder(CHILD));

    let mut trash = LargeTrash::with(0, 0);
    put_new_folder_in(&trash.host, &mut trash.state, CHILD);
    let (data, _) = run_with_an_edit(&mut trash, &at_child, |host, state| {
        upsert_synced_ctr(host, state, NEW_FOLDER, Some(CHILD), "New", None);
    });
    assert_eq!(data["deletedContainerIds"], json!([]));
    assert!(trash.has_folder(NEW_FOLDER) && trash.has_folder(CHILD));
}

#[test]
fn a_folder_that_is_sent_while_the_selected_one_is_checked_is_deleted_on_the_server() {
    let mut trash = LargeTrash::with(0, 0);
    add_home(&trash.host, &mut trash.state);
    for local_id in ["l-only", "l-shared"] {
        move_home(&trash.host, &mut trash.state, local_id);
    }
    put_new_folder_in(&trash.host, &mut trash.state, CHILD);
    let read = "/containers/writer-projections/query";
    let (data, ops) = run_with_an_edit(&mut trash, read, |host, state| {
        upsert_synced_ctr(host, state, NEW_FOLDER, Some(CHILD), "New", None);
    });
    let deleted = json!([NEW_FOLDER, CHILD, PARENT]);
    assert_eq!(data["deletedContainerIds"], deleted, "{ops:?}");
    assert!(ops.iter().any(|op| op.contains(NEW_FOLDER)), "{ops:?}");
}

#[test]
fn an_unsent_document_put_into_a_folder_that_was_not_checked_is_kept() {
    let mut trash = LargeTrash::with(0, 0);
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let read = "/containers/writer-projections/query";
    let (data, _) = run_with_an_edit(&mut trash, read, |host, state| {
        // It stays in the Trash, but another device can have restored PARENT.
        let saved_sync = state.sync.take();
        let input = json!({
            "localId": "c-unsent", "targetContainerId": PARENT, "sourceContainerId": CHILD,
        });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(
        shown_folder(&trash.host, "c-unsent").as_deref(),
        Some(PARENT)
    );
    assert_eq!(data["deletedContainerIds"], json!([CHILD]));
}

#[test]
fn a_folder_that_only_this_device_moved_meanwhile_keeps_its_documents() {
    let cases = [
        (PARENT, PARENT, HOME, json!([CHILD, PARENT])),
        (CHILD, PARENT, HOME, json!([CHILD])),
        // It is still in the Trash, but no longer where the user selected it.
        (CHILD, CHILD, TRASH, json!([CHILD])),
    ];
    for (selected, moved, target, kept) in cases {
        let rpc = crate::test_host::PurgeRpc::purge_container(selected);
        let (data, ops) = purge_with_a_move_meanwhile(&rpc, SIGNED_TRASH, |host, state| {
            show_only_in(host, CHILD);
            move_folder_here(host, state, moved, target);
        });
        assert_eq!(ops, Vec::<String>::new());
        assert_eq!(data["purgedDocumentCount"], 0);
        assert_eq!(data["keptContainerIds"], kept);
    }
}

#[test]
fn a_document_that_only_its_row_shows_elsewhere_is_kept() {
    let mut trash = LargeTrash::with(0, 1);
    let read = "/documents/writer-projections/query";
    let (data, ops) = run_with_an_edit(&mut trash, read, |host, state| {
        move_home(host, state, "b-doomed-000");
        let mut storage = HostStoragePort::new(host);
        let at = "2026-04-07T00:00:00.000Z";
        replace_document_container_links(&mut storage, &doomed_id(0), &[], at).unwrap();
    });
    assert!(!ops.iter().any(|op| op.contains(&doomed_id(0))), "{ops:?}");
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(
        shown_folder(&trash.host, "b-doomed-000").as_deref(),
        Some(HOME)
    );
}

#[test]
fn an_unsent_document_taken_out_and_put_back_during_a_run_is_kept() {
    let mut trash = LargeTrash::with(0, 1);
    add_home(&trash.host, &mut trash.state);
    save_in(&trash.host, &mut trash.state, CHILD, "a-unsent", None);
    // Out while its folder is checked, back while the server deletes the next one.
    let moves = [
        ("/containers/writer-projections/query", [CHILD, HOME]),
        ("/purge", [HOME, CHILD]),
    ];
    let made = Cell::new(0);
    let meanwhile: &Meanwhile<'_> = &|host, state, url| {
        if let Some((_, way)) = moves.get(made.get()).filter(|(path, _)| url.contains(path)) {
            move_between(host, state, "a-unsent", *way);
            made.set(made.get() + 1);
        }
    };
    let (data, _) = trash.run_with(&Value::Null, None, Some(meanwhile));
    assert_eq!(made.get(), 2);
    assert_eq!(data["keptDocumentCount"], 1);
    assert!(trash.is_shown("a-unsent"));
}
