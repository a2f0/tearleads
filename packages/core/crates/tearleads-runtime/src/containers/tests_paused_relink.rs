//! A note moved while its organization is paused waits on this device.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::document_runtime::IntentLinkOperation;

use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_holds::{
    placement_intent_targets, relink_move, setup_placement_doc_and_folders,
};
use crate::sync::recovery::tests_root_membership_sweep::paired_batch_resp;
use crate::sync::tests_live_sync::ORG_ID;
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::test_host::NativeCallbackHost;

/// Lets sync run until it asks for what a move starts with, or for nothing more.
/// Returns whether it did, and all that it asked for.
fn starts_the_move(host: &NativeCallbackHost, state: &mut WasmEngineState) -> (bool, Vec<String>) {
    let mut asked = Vec::new();
    let mut step = call_ok(host, state, "syncStep", &json!({}));
    for _ in 0..16 {
        if find_http_effect(&step).is_none() {
            step = call_ok(host, state, "syncStep", &json!({}));
        }
        let Some((id, _, url, body)) = find_http_effect(&step) else {
            return (false, asked);
        };
        let is_list = url.ends_with("/containers/parent-lanes/query")
            || url.ends_with("/containers/documents/query");
        let is_move = url.ends_with("/documents/writer-projections/query");
        asked.push(url);
        if is_move {
            return (true, asked);
        }
        let root = json!({
            "id": ROOT_ID, "organizationId": ORG_ID, "parentId": Value::Null,
            "effectiveAccessLevel": "admin", "systemSlot": Value::Null,
        });
        let answer = if is_list {
            paired_batch_resp(&body, &[root])
        } else {
            json!({ "results": [] })
        };
        step = deliver_http_json(host, state, id, 200, &answer);
    }
    panic!("sync does not come to an end: {asked:?}")
}

fn pause(host: &NativeCallbackHost, state: &mut WasmEngineState, paused: bool) {
    let params = json!({ "organizationId": ORG_ID, "paused": paused });
    let _ = call_ok(host, state, "setOrgSyncPause", &params);
}

#[test]
fn a_move_is_sent_only_after_its_organization_is_resumed() {
    let [from, also, to] =
        ["81", "82", "83"].map(|end| format!("20000000-0000-4000-8000-0000000000{end}"));
    let doc_id = "30000000-0000-4000-8000-000000000081";
    let (host, mut state, _, _) = setup_placement_doc_and_folders(
        &[(&from, "From"), (&also, "Also"), (&to, "To")],
        doc_id,
        &from,
        &json!({ "localId": "doc-pl", "addContainerIds": [also] }),
        &to,
        "30000000-0000-4000-8000-000000000089",
    );
    pause(&host, &mut state, true);
    let _ = relink_move(&host, &mut state, &from, &to);
    let wanted = (IntentLinkOperation::Link, to);
    let (started, asked) = starts_the_move(&host, &mut state);
    assert!(!started, "{asked:?}");
    assert!(placement_intent_targets(&host, doc_id).contains(&wanted));

    pause(&host, &mut state, false);
    let (started, asked) = starts_the_move(&host, &mut state);
    assert!(started, "{asked:?}");
}
