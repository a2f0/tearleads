//! A document in two selected folders, while this device changes where it is.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;
use tearleads_engine::sync::mutations::purge_local_document_rows;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::ORG_ID;
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_mutations::ROOT_ID;
use crate::tests_remote_purge::{CHILD, KEEP, Meanwhile, ONLY, PARENT, PurgeMock, SHARED, TRASH};
use crate::tests_remote_purge_fixtures::build_trash_purge_projections;
use crate::tests_remote_purge_meanwhile::add_home;
use crate::tests_remote_purge_placement::{
    HOME, engine_with_trash_tree, run_purge, serving, shown_folder,
};

/// Empties a Trash with `SHARED` in two of its folders, `CHILD` and `KEEP`, while
/// the user does `edit` when the server is asked at `path`.
fn empty_two_folders(
    path: &str,
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (NativeCallbackHost, Value, Vec<String>) {
    empty_two_folders_after(|_| {}, path, edit)
}

fn empty_two_folders_after(
    prepare: impl FnOnce(&NativeCallbackHost),
    path: &str,
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (NativeCallbackHost, Value, Vec<String>) {
    let (host, mut state, actor) = engine_with_trash_tree();
    prepare(&host);
    add_home(&host, &mut state);
    upsert_synced_ctr(&host, &mut state, KEEP, Some(TRASH), "Keep", None);
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let folders = [ROOT_ID, TRASH, PARENT, CHILD, KEEP];
    let documents = (SHARED, ONLY, &[][..]);
    let signed = (Some(slot.as_str()), true);
    let projs = build_trash_purge_projections(&host, ORG_ID, folders, documents, signed, &actor);
    let proof = RefCell::new(None);
    let edit: &Meanwhile<'_> = &|host, state, url| {
        if url.contains(path) {
            edit(host, state);
        }
    };
    let mock = PurgeMock {
        shared_proj: &projs.shared_proj,
        meanwhile: Some(edit),
        ..serving(&projs, &proof)
    };
    let input = json!({ "trashContainerId": TRASH });
    let (result, ops) = run_purge(&host, &mut state, "emptyTrash", &input, &mock);
    assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
    let asked = ops.into_iter().filter(|op| op.contains(SHARED));
    (host, result["data"].clone(), asked.collect())
}

#[test]
fn a_document_in_two_selected_folders_stays_in_the_one_restored_during_its_unlink() {
    let (host, data, asked) = empty_two_folders("/unlink", |host, state| {
        upsert_synced_ctr(host, state, PARENT, Some(HOME), "Parent", None);
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(CHILD));
}

#[test]
fn a_document_is_not_taken_out_of_a_folder_restored_before_the_unlink_is_sent() {
    // It would be taken out of KEEP first, and then purged from CHILD.
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders(read, |host, state| {
        upsert_synced_ctr(host, state, KEEP, Some(HOME), "Keep", None);
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(KEEP));
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
}

#[test]
fn a_first_document_that_a_slow_run_cannot_finish_does_not_stop_the_deletion() {
    // The unlink is not sent after all, and by then the run has no time left.
    let only_shared = |host: &NativeCallbackHost| {
        purge_local_document_rows(&mut HostStoragePort::new(host), "l-only").unwrap();
    };
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders_after(only_shared, read, |host, state| {
        upsert_synced_ctr(host, state, KEEP, Some(HOME), "Keep", None);
        host.advance_ms(16_000);
    });
    assert!(asked.is_empty(), "{asked:?}");
    assert!(shown_folder(&host, "l-shared").is_some());
    // The next run starts with something else, so the caller goes on.
    let left: Value = serde_json::from_str(data["continuation"].as_str().unwrap()).unwrap();
    assert_eq!(left["documents"], json!([]), "{data}");
    assert_eq!(data["keptDocumentCount"], 1);
}

#[test]
fn a_document_that_the_user_puts_elsewhere_during_its_unlink_is_not_purged() {
    // Out of CHILD, the last folder that it would be purged from, or besides it.
    for (left, shown) in [(&[CHILD][..], vec![HOME]), (&[][..], vec![CHILD, HOME])] {
        let (host, data, asked) = empty_two_folders("/unlink", |host, state| {
            let saved_sync = state.sync.take();
            let input = json!({
                "localId": "l-shared", "addContainerIds": [HOME], "removeContainerIds": left,
            });
            let _ = call_ok(host, state, "relinkDocument", &input);
            state.sync = saved_sync;
        });
        assert_eq!(asked.len(), 1, "{asked:?}");
        assert_eq!(data["keptDocumentCount"], 1);
        let mut links =
            list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
        links.sort();
        let mut shown = shown;
        shown.sort_unstable();
        assert_eq!(links, shown);
        // Not in a folder that the user has taken it out of.
        let folder = shown_folder(&host, "l-shared").unwrap();
        assert!(links.contains(&folder), "{folder} is not in {links:?}");
    }
}

#[test]
fn a_folder_restored_before_its_unlink_is_signed_keeps_its_local_link() {
    // The document stays in KEEP then, so it is taken out of CHILD instead.
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders(read, |host, state| {
        upsert_synced_ctr(host, state, KEEP, Some(HOME), "Keep", None);
        let saved_sync = state.sync.take();
        let input = json!({ "localId": "l-shared", "addContainerIds": [HOME] });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    let links = list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
    assert_eq!(links.len(), 2, "{links:?}");
    for folder in [HOME, KEEP] {
        assert!(
            links.iter().any(|id| id == folder),
            "{folder} is not in {links:?}"
        );
    }
}

#[test]
fn a_document_left_only_in_the_folder_of_its_unlink_is_shown_where_it_stays() {
    // The user takes it out of KEEP, which the server has not heard of.
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders(read, |host, state| {
        upsert_synced_ctr(host, state, KEEP, Some(HOME), "Keep", None);
        let saved_sync = state.sync.take();
        let input = json!({ "localId": "l-shared", "removeContainerIds": [KEEP] });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(KEEP));
    let links = list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
    assert_eq!(links, [KEEP]);
    // It holds back no folder that it has left.
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
}

#[test]
fn a_document_put_into_a_folder_restored_during_its_unlink_is_shown_there() {
    let (host, data, asked) = empty_two_folders("/unlink", |host, state| {
        upsert_synced_ctr(host, state, PARENT, Some(HOME), "Parent", None);
        let saved_sync = state.sync.take();
        let input = json!({
            "localId": "l-shared", "addContainerIds": [PARENT],
            "removeContainerIds": [CHILD, KEEP],
        });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["purgedDocumentCount"], 1);
    let links = list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
    assert_eq!(links, [PARENT]);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(PARENT));
}
