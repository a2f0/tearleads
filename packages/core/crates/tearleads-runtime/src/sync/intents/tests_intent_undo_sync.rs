//! What the server is asked for after a move was taken back or cancelled.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::container_hierarchy::repoint_unlinked_doc_primary;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_core::canonical::StringSet;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use crate::containers::tests_remote_purge::{
    CHILD as TEAM, KEEP as PRIVATE, ONLY, PARENT, SHARED as NOTE, TRASH, setup_trash_tree,
};
use crate::containers::tests_remote_purge_fixtures::{
    TrashPurgeProjections, build_trash_purge_projections,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::test_host::NativeCallbackHost;

#[path = "tests_unlink_after_new_key.rs"]
mod unlink_after_new_key;

const HEAD_READ: &str = "/documents/writer-projections/query";

/// A note in `PRIVATE`, and what a server has signed for it: in both folders, or
/// in `PRIVATE` only.
fn private_note() -> (NativeCallbackHost, WasmEngineState, TrashPurgeProjections) {
    let (host, mut state, actor) = setup_authed_engine(true);
    setup_trash_tree(
        &host,
        &mut state,
        [TRASH, PRIVATE, PARENT, TEAM, NOTE, ONLY],
    );
    let at = "2026-04-07T00:00:00.000Z";
    let mut storage = HostStoragePort::new(&host);
    replace_document_container_links(&mut storage, NOTE, &[PRIVATE], at).unwrap();
    let left = StringSet::from([TEAM.to_owned()]);
    repoint_unlinked_doc_primary(&mut storage, "l-shared", &left, PRIVATE, at).unwrap();
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let folders = [ROOT_ID, TRASH, PARENT, TEAM, PRIVATE];
    let signed = build_trash_purge_projections(
        &host,
        ORG_ID,
        folders,
        (NOTE, ONLY, &[]),
        (Some(slot.as_str()), false),
        &actor,
    );
    (host, state, signed)
}

fn relink(host: &NativeCallbackHost, state: &mut WasmEngineState, to: &[&str], from: &[&str]) {
    let input = json!({
        "localId": "l-shared", "addContainerIds": to, "removeContainerIds": from,
    });
    let _ = call_ok(host, state, "relinkDocument", &input);
}

/// Syncs the queued move with a server that shows the note at `head`, and returns
/// what it was asked. `refused` is the path it answers with 403.
fn sync(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    (head, signed): (&Value, &TrashPurgeProjections),
    refused: &str,
) -> Vec<String> {
    let mut asked = Vec::new();
    let mut step = call_ok(host, state, "syncStep", &json!({}));
    for _ in 0..20 {
        let Some((request, _, url, _)) = find_http_effect(&step) else {
            break;
        };
        let path = url.trim_start_matches("https://api.example");
        let answer = match path {
            HEAD_READ => head.clone(),
            "/containers/writer-projections/query" => signed.child_ctr_batch.clone(),
            _ if path.ends_with("/attachments") => json!({ "attachments": [] }),
            _ if path.ends_with("/link") || path.ends_with("/unlink") => json!({ "ok": true }),
            // The move is settled, and the rest of the sync begins.
            _ => break,
        };
        let is_refused = !refused.is_empty() && path.ends_with(refused);
        let (status, answer) = if is_refused {
            (403, json!({ "error": "denied" }))
        } else {
            (200, answer)
        };
        asked.push(path.to_owned());
        step = deliver_http_json(host, state, request, status, &answer);
        if is_refused {
            break;
        }
    }
    asked
}

fn queued(host: &NativeCallbackHost) -> Option<LocalIntentRecord> {
    let mut storage = HostStoragePort::new(host);
    get_local_intent(&mut storage, LocalIntentLane::DocumentPlacement, NOTE).unwrap()
}

fn shown_in(host: &NativeCallbackHost) -> Vec<String> {
    let mut links = list_document_container_links(&mut HostStoragePort::new(host), NOTE).unwrap();
    links.sort();
    links
}

#[test]
fn a_note_moved_there_and_back_before_it_was_sent_is_never_shared() {
    let (host, mut state, signed) = private_note();
    relink(&host, &mut state, &[TEAM], &[PRIVATE]);
    relink(&host, &mut state, &[PRIVATE], &[TEAM]);
    let asked = sync(&host, &mut state, (&signed.shared_after, &signed), "");
    assert_eq!(asked, [HEAD_READ]);
    assert_eq!(queued(&host), None);
    assert_eq!(shown_in(&host), [PRIVATE]);
}

#[test]
fn a_link_that_the_server_accepted_is_removed_there_after_the_way_back() {
    let (host, mut state, signed) = private_note();
    relink(&host, &mut state, &[TEAM], &[PRIVATE]);
    relink(&host, &mut state, &[PRIVATE], &[TEAM]);
    let asked = sync(&host, &mut state, (&signed.shared_proj, &signed), "");
    assert_eq!(asked[0], HEAD_READ);
    let unlink = format!("/documents/{NOTE}/unlink");
    let links = asked.iter().filter(|path| path.ends_with("link"));
    assert_eq!(links.collect::<Vec<_>>(), [&unlink], "{asked:?}");
    assert_eq!(queued(&host), None);
    assert_eq!(shown_in(&host), [PRIVATE]);
}

#[test]
fn a_refused_way_back_stays_visible_and_shows_where_the_note_is() {
    let (host, mut state, signed) = private_note();
    relink(&host, &mut state, &[TEAM], &[PRIVATE]);
    relink(&host, &mut state, &[PRIVATE], &[TEAM]);
    let asked = sync(&host, &mut state, (&signed.shared_proj, &signed), "/unlink");
    assert!(asked.last().unwrap().ends_with("/unlink"), "{asked:?}");
    let refused = queued(&host).expect("the refused way back");
    assert_eq!(refused.sync_status, LocalIntentSyncStatus::Denied);
    assert_eq!(shown_in(&host), [TEAM, PRIVATE]);
    // Nothing is sent for it once more after "Cancel".
    let cancel = json!({ "localId": "l-shared" });
    let _ = call_ok(&host, &mut state, "relinkDocument", &cancel);
    assert_eq!(queued(&host), None);
    assert_eq!(shown_in(&host), [TEAM, PRIVATE]);
}

#[test]
fn a_cancelled_move_only_asks_where_the_note_is() {
    for is_way_back in [false, true] {
        let (host, mut state, signed) = private_note();
        relink(&host, &mut state, &[TEAM], &[PRIVATE]);
        if is_way_back {
            relink(&host, &mut state, &[PRIVATE], &[TEAM]);
        }
        let cancel = json!({ "localId": "l-shared" });
        let cancelled = call_ok(&host, &mut state, "relinkDocument", &cancel);
        assert_eq!(cancelled["changed"], true);
        // It stays in the list until the server has answered.
        assert!(queued(&host).is_some());
        assert_eq!(shown_in(&host), [PRIVATE]);
        let asked = sync(&host, &mut state, (&signed.shared_proj, &signed), "");
        assert_eq!(asked, [HEAD_READ]);
        assert_eq!(queued(&host), None);
        assert_eq!(shown_in(&host), [TEAM, PRIVATE]);
    }
}

#[test]
fn a_cancelled_move_that_cannot_be_checked_stays_and_is_checked_again() {
    let (host, mut state, signed) = private_note();
    relink(&host, &mut state, &[TEAM], &[PRIVATE]);
    let cancel = json!({ "localId": "l-shared" });
    let _ = call_ok(&host, &mut state, "relinkDocument", &cancel);
    let asked = sync(&host, &mut state, (&signed.shared_proj, &signed), HEAD_READ);
    assert_eq!(asked, [HEAD_READ]);
    let refused = queued(&host).expect("the check that was refused");
    assert_eq!(refused.sync_status, LocalIntentSyncStatus::Denied);
    let _ = call_ok(&host, &mut state, "relinkDocument", &cancel);
    let again = queued(&host).expect("one more check");
    assert_eq!(again.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(again.failure_code, None);
    assert_ne!(again.id, refused.id);
}

#[test]
fn edits_wait_after_a_cancelled_link_until_the_read_settles() {
    use tearleads_client::repos::waiting_moves::document_waits_for_move;
    let (host, mut state, signed) = private_note();
    relink(&host, &mut state, &[TEAM], &[]);
    let cancel = json!({ "localId": "l-shared" });
    let _ = call_ok(&host, &mut state, "relinkDocument", &cancel);
    let mut storage = HostStoragePort::new(&host);
    assert!(
        document_waits_for_move(&mut storage, "l-shared", NOTE).unwrap(),
        "edits must wait while a cancelled link still checks the server"
    );
    let asked = sync(&host, &mut state, (&signed.shared_proj, &signed), "");
    assert_eq!(asked, [HEAD_READ]);
    assert_eq!(queued(&host), None);
    assert!(!document_waits_for_move(&mut storage, "l-shared", NOTE).unwrap());
}

#[test]
fn what_is_left_to_ask_keeps_what_the_server_may_have() {
    use IntentLinkOperation::{Keep, Link, Undo, Unlink};
    let steps = [
        (None, Link, Unlink),
        (Some(Link), Link, Undo),
        (Some(Undo), Link, Undo),
        (Some(Keep), Keep, Unlink),
        (Some(Unlink), Keep, Unlink),
    ];
    for (queued, wanted, not_wanted) in steps {
        assert_eq!(IntentLinkOperation::after(queued, true), wanted);
        assert_eq!(IntentLinkOperation::after(queued, false), not_wanted);
    }
}
