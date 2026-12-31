//! A move or link that the server may have seen is taken back on the server too.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::{
    find_document_by_server_id, list_document_container_links, upsert_document,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;

use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_holds::{
    MOVE_DOC_ID, MOVE_F1, MOVE_F2, MOVE_F3, deliver_container_batch, placement_intent_targets,
    relink_move, setup_placement_doc_and_folders, start_move_f1_to,
};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::test_host::NativeCallbackHost;

const META_DOC_ID: &str = "30000000-0000-4000-8000-000000000069";

/// The connection is lost, so this device cannot know what the server has done.
pub(crate) fn lose_the_answer(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request: u64,
) {
    let input = json!({ "requestId": request, "message": "connection lost" });
    let _ = call_ok(host, state, "syncDeliverHttpError", &input);
}

/// Accepts the link to F2 and loses the answer to the request after it.
fn accept_the_link_only(host: &NativeCallbackHost, state: &mut WasmEngineState, step: &Value) {
    let (link, _, url, _) = find_http_effect(step).expect("POST /link");
    assert!(
        url.ends_with(&format!("/documents/{MOVE_DOC_ID}/link")),
        "{url}"
    );
    let step = deliver_http_json(host, state, link, 200, &json!({ "ok": true }));
    let (next, _, _, _) = find_http_effect(&step).expect("the request after the link");
    lose_the_answer(host, state, next);
}

/// A move from F1 to F2 of which the server has accepted only the link, with the
/// pre-move document head already warm in the session cache.
fn half_sent_move() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state, _, target, request) = start_move_f1_to(MOVE_F3, MOVE_F2, META_DOC_ID);
    let _ = deliver_http_json(
        &host,
        &mut state,
        request,
        403,
        &json!({ "error": "denied" }),
    );
    let _ = relink_move(&host, &mut state, MOVE_F1, MOVE_F2);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (batch, _, _, _) = find_http_effect(&step).expect("F2 container batch");
    let step = deliver_container_batch(&host, &mut state, batch, &target, MOVE_F2);
    accept_the_link_only(&host, &mut state, &step);
    (host, state)
}

fn assert_f2_is_taken_back(host: &NativeCallbackHost) {
    let links =
        list_document_container_links(&mut HostStoragePort::new(host), MOVE_DOC_ID).unwrap();
    assert!(!links.iter().any(|id| id == MOVE_F2), "{links:?}");
    let targets = placement_intent_targets(host, MOVE_DOC_ID);
    let undo = (IntentLinkOperation::Undo, MOVE_F2.to_owned());
    assert!(targets.contains(&undo), "{targets:?}");
}

/// The next request once the wait after a lost answer is over, which must be a
/// fresh read.
pub(crate) fn assert_next_is_a_read(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    path: &str,
) {
    host.advance_ms(60_000);
    let step = call_ok(host, state, "syncStep", &json!({}));
    let (_, _, url, _) = find_http_effect(&step).unwrap_or_else(|| panic!("a read: {step}"));
    assert!(url.ends_with(path), "{url}");
}

const HEAD_READ: &str = "/documents/writer-projections/query";

#[test]
fn a_half_sent_move_that_is_moved_back_is_taken_back_on_the_server() {
    let (host, mut state) = half_sent_move();
    let _ = relink_move(&host, &mut state, MOVE_F2, MOVE_F1);
    assert_f2_is_taken_back(&host);
    assert_next_is_a_read(&host, &mut state, HEAD_READ);
}

fn cancel_doc_pl(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let _ = crate::test_host::relink_document_proto(
        host,
        state,
        &crate::test_host::relink_req("doc-pl"),
    )
    .unwrap();
}

#[test]
fn a_half_sent_move_that_is_cancelled_is_checked_on_the_server() {
    let (host, mut state) = half_sent_move();
    cancel_doc_pl(&host, &mut state);
    assert_f2_is_taken_back(&host);
    assert_next_is_a_read(&host, &mut state, HEAD_READ);
}

fn deliver_unsigned_listing_for_f1(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    linked: &[&str],
) {
    // The listing names the head that the device has verified for the move.
    let mut storage = HostStoragePort::new(host);
    let verified =
        list_access_manifest_checkpoints_of_object(&mut storage, "document", MOVE_DOC_ID).unwrap();
    let existing_hash = verified[0].manifest_hash.clone();
    let stored = find_document_by_server_id(&mut storage, "documents", MOVE_DOC_ID).unwrap();
    let mut row = stored.unwrap();
    row.access_state_hash = Some(existing_hash.clone());
    let _ = upsert_document(&mut storage, &row).unwrap();
    let mut step = crate::test_host::sync_on_ws_frame_proto(
        host,
        state,
        &serde_json::to_string(&json!({
            "type": "document_mutation_created",
            "documentId": MOVE_DOC_ID,
            "containerIds": [MOVE_F1],
            "eventType": "document.link",
        }))
        .unwrap(),
    );
    let f1_lane = format!("docs:{MOVE_F1}");
    let mut delivered = false;
    for _ in 0..8 {
        let Some((req, _, url, body)) = crate::test_host::find_proto_http(&step) else {
            break;
        };
        if !delivered && url.ends_with("/containers/documents/query") {
            let lanes = body["lanes"].as_array().unwrap();
            let results: Vec<Value> = lanes
                .iter()
                .map(|lane| {
                    let lane_id = lane["laneId"].as_str().unwrap();
                    let items = if lane_id == f1_lane {
                        json!([{
                            "id": MOVE_DOC_ID, "currentAccessEpoch": 2,
                            "currentAccessStateHash": existing_hash,
                            "effectiveAccessLevel": "admin", "linkedContainerIds": linked,
                            "updateCount": 0, "createdAt": "2026-04-07T00:00:00.000Z",
                            "updatedAt": "2026-04-07T00:00:00.000Z",
                        }])
                    } else {
                        json!([])
                    };
                    json!({ "laneId": lane_id, "page": {
                        "items": items, "tombstones": [], "hasMore": false, "nextWatermark": null,
                    }})
                })
                .collect();
            delivered = lanes.iter().any(|l| l["laneId"].as_str() == Some(&f1_lane));
            step = crate::test_host::deliver_http_json_proto(
                host,
                state,
                req,
                200,
                &json!({ "results": results }),
            );
            continue;
        }
        assert!(url.contains("/containers/"), "unexpected url {url}");
        step = crate::test_host::deliver_http_json_proto(
            host,
            state,
            req,
            200,
            &nothing_listed(&body),
        );
    }
    assert!(delivered, "expected unsigned folder listing crawl");
    assert!(
        crate::test_host::find_send_http_effect(&step).is_none(),
        "unsigned listing crawl should settle cleanly: {step:?}"
    );
}

#[test]
fn a_check_that_is_refused_does_not_settle_by_what_was_read_before() {
    let (host, mut state) = half_sent_move();
    cancel_doc_pl(&host, &mut state);
    host.advance_ms(60_000);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (read, _, _, _) = find_http_effect(&step).expect("the check");
    let denied = json!({ "error": "denied" });
    let step = deliver_http_json(&host, &mut state, read, 403, &denied);
    assert!(
        find_http_effect(&step).is_none(),
        "a refused cancelled check must not queue unsigned folder revalidation"
    );
    // Even if an unrelated unsigned folder listing reports different links,
    // it must not mark the cancelled intent reconciled or overwrite local links.
    deliver_unsigned_listing_for_f1(&host, &mut state, &[MOVE_F1, MOVE_F3]);
    let mut storage = HostStoragePort::new(&host);
    let parked = get_local_intent(
        &mut storage,
        LocalIntentLane::DocumentPlacement,
        MOVE_DOC_ID,
    )
    .unwrap()
    .expect("cancelled intent must stay parked");
    assert!(tearleads_engine::editing::is_cancelled(&parked));
    assert_eq!(
        list_document_container_links(&mut storage, MOVE_DOC_ID).unwrap(),
        [MOVE_F1]
    );
    // It is not taken for checked, so "Cancel" checks it once more.
    cancel_doc_pl(&host, &mut state);
    assert_next_is_a_read(&host, &mut state, HEAD_READ);
}

#[test]
fn a_half_sent_move_is_taken_back_on_the_server_after_a_restart_too() {
    let (host, state) = half_sent_move();
    drop(state);
    let mut restarted = WasmEngineState::new();
    let _ = relink_move(&host, &mut restarted, MOVE_F2, MOVE_F1);
    assert_f2_is_taken_back(&host);
}

#[test]
fn one_of_two_links_that_the_server_has_is_taken_back_there() {
    let (host, mut state, document, target) = setup_placement_doc_and_folders(
        &[(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")],
        MOVE_DOC_ID,
        MOVE_F1,
        &crate::test_host::relink_links_req("doc-pl", &[MOVE_F2, MOVE_F3], &[]),
        MOVE_F2,
        META_DOC_ID,
    );
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (head, _, _, _) = find_http_effect(&step).expect("the document's head");
    let step = deliver_http_json(&host, &mut state, head, 200, &document.projection);
    let (folder, _, _, _) = find_http_effect(&step).expect("F2");
    let step = deliver_container_batch(&host, &mut state, folder, &target, MOVE_F2);
    accept_the_link_only(&host, &mut state, &step);
    let remove = crate::test_host::relink_links_req("doc-pl", &[], &[MOVE_F2]);
    let _ = crate::test_host::relink_document_proto(&host, &mut state, &remove).unwrap();
    assert_f2_is_taken_back(&host);
}

#[test]
fn a_legacy_targetless_move_that_is_moved_back_takes_back_on_the_server() {
    use tearleads_client::ports::{SqlQuery, StoragePort as _};
    let (host, mut state) = half_sent_move();
    // Simulate a legacy pre-targets `document.placement` row with no target table rows.
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"DELETE FROM "document_intent_link_targets""#.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
    let _ = relink_move(&host, &mut state, MOVE_F2, MOVE_F1);
    assert_f2_is_taken_back(&host);
    assert_next_is_a_read(&host, &mut state, HEAD_READ);
}

#[test]
fn a_legacy_targetless_link_that_is_cancelled_takes_back_the_link() {
    use tearleads_client::ports::{SqlQuery, StoragePort as _};
    let mut link_req = crate::test_host::relink_links_req("doc-pl", &[MOVE_F2], &[]);
    link_req.target_container_id = Some(MOVE_F2.to_owned());
    let (host, mut state, _, _) = setup_placement_doc_and_folders(
        &[(MOVE_F1, "F1"), (MOVE_F2, "F2")],
        MOVE_DOC_ID,
        MOVE_F1,
        &link_req,
        MOVE_F2,
        META_DOC_ID,
    );
    // Simulate a legacy target-less `document.link` row (`source_container_id IS NULL`).
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"DELETE FROM "document_intent_link_targets""#.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
    cancel_doc_pl(&host, &mut state);
    assert_eq!(
        list_document_container_links(&mut HostStoragePort::new(&host), MOVE_DOC_ID).unwrap(),
        [MOVE_F1]
    );
    assert_eq!(
        placement_intent_targets(&host, MOVE_DOC_ID),
        [(IntentLinkOperation::Undo, MOVE_F2.to_owned())]
    );
}

#[test]
fn a_document_sync_while_a_cancelled_check_is_parked_keeps_local_links_intact() {
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
    use crate::sync::tests_live_sync_fixtures::build_doc_projection_fixture;
    use tearleads_client::repos::documents::get_document_projection;
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, MOVE_F1, Some(ROOT_ID), "F1", None);
    upsert_synced_ctr(&host, &mut state, MOVE_F2, Some(ROOT_ID), "F2", None);
    let saved_sync = state.sync.take();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-pl", "documentId": MOVE_DOC_ID, "containerId": MOVE_F1,
            "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": "Note",
        }),
    );
    state.sync = saved_sync;
    let _ = relink_move(&host, &mut state, MOVE_F1, MOVE_F2);
    cancel_doc_pl(&host, &mut state);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (read, _, url, _) = find_http_effect(&step).expect("cancelled head check");
    assert!(url.ends_with(HEAD_READ), "{url}");
    let _ = deliver_http_json(&host, &mut state, read, 403, &json!({ "error": "denied" }));

    // Trigger a DocumentSync pull whose verified head places the doc in F2.
    let f2_head = build_doc_projection_fixture(&host, ORG_ID, MOVE_F2, MOVE_DOC_ID, &actor);
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "doc-pl", "documentId": MOVE_DOC_ID }),
    );
    let mut step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let mut pulled_head = false;
    for _ in 0..8 {
        let Some((req, _, url, _)) = find_http_effect(&step) else {
            break;
        };
        if url.ends_with(HEAD_READ) {
            pulled_head = true;
            step = deliver_http_json(&host, &mut state, req, 200, &f2_head.projection);
        } else if url.ends_with("/sync") || url.ends_with("/documents/pulls/query") {
            let synced = json!({
                "documentId": MOVE_DOC_ID, "commitLsn": "0/0", "commitLsnMode": "untracked",
                "acceptedOutgoingUpdateIds": [], "contentKeyBundles": [], "updates": [],
                "pullPage": {
                    "hasMore": false, "nextCursor": null, "throughUpdateCount": 0,
                    "throughUpdateId": null,
                },
            });
            let resp = if url.ends_with("/documents/pulls/query") {
                json!({ "results": [{ "documentId": MOVE_DOC_ID, "sync": synced }] })
            } else {
                synced
            };
            step = deliver_http_json(&host, &mut state, req, 200, &resp);
        } else {
            panic!("unexpected url during doc sync: {url}");
        }
    }
    assert!(pulled_head, "expected DocumentSync to read verified head");
    let mut storage = HostStoragePort::new(&host);
    let parked = get_local_intent(
        &mut storage,
        LocalIntentLane::DocumentPlacement,
        MOVE_DOC_ID,
    )
    .unwrap()
    .expect("cancelled intent must stay parked");
    assert!(tearleads_engine::editing::is_cancelled(&parked));
    assert_eq!(
        list_document_container_links(&mut storage, MOVE_DOC_ID).unwrap(),
        [MOVE_F1]
    );
    assert_eq!(
        get_document_projection(&mut storage, "doc-pl")
            .unwrap()
            .unwrap()
            .container_id
            .as_deref(),
        Some(MOVE_F1)
    );
}
