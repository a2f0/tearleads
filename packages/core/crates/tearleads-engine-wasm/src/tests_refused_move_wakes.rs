//! A folder move the server refused is sent again by each of its wakes, and only
//! once per wake.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::intents::{LocalIntentHold, LocalIntentSyncStatus};

use crate::tests_mutations::ROOT_ID;
use crate::tests_refused_move_world::{
    DEST, ELSEWHERE, FOLDER, NOTHING, OTHER, World, listed, restored, root_ids_item, sent,
};

#[test]
fn retry_sends_the_refused_move_of_that_item_only() {
    let mut world = World::with_refused_move();
    world.move_folder(OTHER, DEST);
    assert_eq!(world.run(), [sent(OTHER)]);

    world.retry(FOLDER);
    assert_eq!(world.run(), [sent(FOLDER)]);
    world.assert_parked(FOLDER);
    world.assert_parked(OTHER);
}

#[test]
fn sync_now_without_an_item_leaves_a_refused_move_parked() {
    let mut world = World::with_refused_move();
    for params in [json!({}), json!({ "resetBackoff": true })] {
        let _ = world.call("syncRequestCrawl", &params);
        assert_eq!(world.run(), NOTHING, "{params}");
        world.assert_parked(FOLDER);
    }
}

#[test]
fn a_launch_sends_a_refused_move_again() {
    let mut world = World::with_refused_move();
    world.relaunch();
    assert_eq!(world.run(), [sent(FOLDER)]);
    world.assert_parked(FOLDER);
}

#[test]
fn a_renewed_session_leaves_a_refused_move_parked() {
    let mut world = World::with_refused_move();
    world.set_session("bearer-renewed");
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
}

#[test]
fn access_coming_back_sends_a_refused_move_again_once() {
    for (folder, less, enough) in [(FOLDER, "write", "admin"), (DEST, "read", "write")] {
        let mut world = World::with_refused_move();
        let lost = world.list(vec![listed(folder, ROOT_ID, less)]);
        assert_eq!(lost, NOTHING, "losing access sends nothing");
        world.assert_parked(FOLDER);

        let back = world.list(vec![listed(folder, ROOT_ID, enough)]);
        assert_eq!(back, [sent(FOLDER)]);
        world.assert_parked(FOLDER);
        for _ in 0..3 {
            let same = world.list(vec![listed(folder, ROOT_ID, enough)]);
            assert_eq!(same, NOTHING, "the same level again is no new cause");
        }
    }
}

#[test]
fn a_move_refused_every_time_adds_nothing_to_an_idle_sync() {
    let mut world = World::with_refused_move();
    assert_eq!(world.run_for_an_hour(), NOTHING, "parked");
    world.retry(FOLDER);
    assert_eq!(world.run_for_an_hour(), [sent(FOLDER)], "one retry");
    world.relaunch();
    assert_eq!(world.run_for_an_hour(), [sent(FOLDER)], "one launch");
    world.assert_parked(FOLDER);
}

#[test]
fn a_woken_move_fetches_both_folders_again() {
    let mut world = World::with_refused_move();
    world.retry(FOLDER);
    let before = world.server.requests.len();
    let _ = world.run();
    let sent = &world.server.requests[before..];
    let at = sent
        .iter()
        .position(|path| path.ends_with("/move"))
        .unwrap();
    assert!(
        sent[..at]
            .iter()
            .any(|path| path.ends_with("/containers/writer-projections/query")),
        "no fresh copies before the move: {sent:?}"
    );
}

#[test]
fn a_warm_root_membership_sweep_restoring_access_wakes_a_refused_move() {
    let mut world = World::with_refused_move();
    // Downgrade `ROOT_ID` (propagating `"read"` to `FOLDER` and `DEST`) via full
    // root listing, then run a warm paired `idsOnly` root-membership sweep that
    // restores `ROOT_ID` to `"admin"` without emitting a full container summary.
    let mut root_read = listed(ROOT_ID, ROOT_ID, "read");
    root_read["parentId"] = serde_json::Value::Null;
    world.server.listed = vec![root_read];
    let _ = world.call("syncRequestCrawl", &json!({}));
    assert_eq!(world.run(), NOTHING, "downgrading access sends nothing");
    world.assert_parked(FOLDER);

    world.save_root_watermark();
    world.server.root_ids_items = vec![root_ids_item(ROOT_ID, "admin")];
    let _ = world.call("syncRequestCrawl", &json!({}));
    assert_eq!(
        world.run(),
        [sent(FOLDER)],
        "warm idsOnly root-membership sweep restoring access must wake refused move"
    );
    world.assert_parked(FOLDER);

    let _ = world.call("syncRequestCrawl", &json!({}));
    assert_eq!(
        world.run(),
        NOTHING,
        "repeating the same restored level wakes nothing"
    );
}

#[test]
fn a_launch_with_credentials_before_session_still_wakes_once() {
    let mut world = World::with_refused_move();
    assert_eq!(world.relaunch_credentials_first(), [sent(FOLDER)]);
    world.assert_parked(FOLDER);

    world.set_session("bearer-renewed");
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
}

#[test]
fn retry_clears_intent_backoff_immediately() {
    let mut world = World::with_refused_move();
    world.server.move_status = 503;
    world.retry(FOLDER);
    assert_eq!(world.run(), [sent(FOLDER)], "first retry hits 503 backoff");
    assert_eq!(world.run(), NOTHING, "still waiting in intent backoff");

    world.server.move_status = 403;
    world.retry(FOLDER);
    assert_eq!(
        world.run(),
        [sent(FOLDER)],
        "explicit retry clears struct:intents backoff immediately"
    );
    world.assert_parked(FOLDER);
}

fn world_with_missing_dest_waiting_move(reason: &str) -> World {
    let mut world = World::new();
    world.start();
    world.move_folder(FOLDER, DEST);
    world.remove(DEST, reason);
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    assert_eq!(world.parent_of(DEST), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));
    let parked = world
        .queued_move(FOLDER)
        .expect("waiting move stays parked");
    assert_eq!(
        (parked.sync_status, parked.failure_code.as_deref()),
        (
            LocalIntentSyncStatus::Unavailable,
            Some("missing_local_container"),
        )
    );
    world
}

#[test]
fn a_waiting_move_parked_for_missing_destination_wakes_when_destination_returns() {
    let mut world = world_with_missing_dest_waiting_move("access_revoked");

    let back = world.list(vec![restored(DEST)]);
    assert_eq!(
        back,
        [sent(FOLDER)],
        "restoring the missing destination must wake and send the waiting move"
    );
}

#[test]
fn a_waiting_move_parked_for_missing_destination_clears_when_peer_moves_folder_elsewhere() {
    // 1. Peer moves `FOLDER` to `ELSEWHERE` and its parent listing arrives.
    let mut listed_world = world_with_missing_dest_waiting_move("deleted");
    listed_world.serve_under(FOLDER, ELSEWHERE);
    listed_world.server.listed = vec![listed(FOLDER, ELSEWHERE, "admin")];
    let _ = listed_world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    assert_eq!(listed_world.run(), NOTHING);
    assert_eq!(listed_world.queued_move(FOLDER), None);
    assert_eq!(listed_world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));

    // 2. Peer moves `FOLDER` to `ELSEWHERE` unseen; manual retry verifies and clears.
    let mut retry_world = world_with_missing_dest_waiting_move("deleted");
    retry_world.serve_under(FOLDER, ELSEWHERE);
    retry_world.retry(FOLDER);
    assert_eq!(retry_world.run(), NOTHING);
    assert_eq!(retry_world.queued_move(FOLDER), None);
    assert_eq!(retry_world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));

    // 3. Dishonest unsigned listings (both a root-lane `parentId: null` listing
    //    while paused — which skips `wake_if_listed_elsewhere` and hits
    //    `update_unsynced_container_move_source` directly — and a child listing
    //    claiming `ELSEWHERE` while server keeps `ROOT_ID`) must neither drop
    //    the move, mutate its status, nor overwrite `source_container_id`.
    let mut dishonest = world_with_missing_dest_waiting_move("deleted");
    let _ = dishonest.call(
        "setOrgSyncPause",
        &json!({ "organizationId": crate::tests_live_sync::ORG_ID, "paused": true }),
    );
    let mut dishonest_root = listed(FOLDER, ROOT_ID, "admin");
    dishonest_root["parentId"] = serde_json::Value::Null;
    dishonest.server.listed = vec![dishonest_root];
    let _ = dishonest.call("syncRequestCrawl", &json!({}));
    assert_eq!(dishonest.run(), NOTHING);
    assert!(
        dishonest.server.listed.is_empty(),
        "paused-org root listing must reach apply_container_parent_page"
    );
    let _ = dishonest.call(
        "setOrgSyncPause",
        &json!({ "organizationId": crate::tests_live_sync::ORG_ID, "paused": false }),
    );
    dishonest.server.listed = vec![listed(FOLDER, ELSEWHERE, "admin")];
    let _ = dishonest.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    assert_eq!(dishonest.run(), NOTHING);
    for pass in ["dishonest listing", "manual retry", "relaunch"] {
        if pass == "manual retry" {
            dishonest.retry(FOLDER);
            assert_eq!(dishonest.run(), NOTHING);
        } else if pass == "relaunch" {
            dishonest.relaunch();
            assert_eq!(dishonest.run(), NOTHING);
        }
        let kept = dishonest
            .queued_move(FOLDER)
            .expect("waiting move must stay parked");
        assert_eq!(
            (
                kept.sync_status,
                kept.failure_code.as_deref(),
                kept.hold,
                kept.source_container_id.as_deref(),
            ),
            (
                LocalIntentSyncStatus::Unavailable,
                Some("missing_local_container"),
                LocalIntentHold::None,
                Some(ROOT_ID),
            ),
            "{pass}"
        );
        assert_eq!(dishonest.parent_of(FOLDER).as_deref(), Some(DEST), "{pass}");
    }
}

const STRUCTURAL_LIMIT_CASES: [(&str, &str); 2] = [
    ("container_path_too_deep", "path_too_deep"),
    (
        "container_carried_rekey_limit_reached",
        "carried_rekey_limit_reached",
    ),
];

#[test]
fn sync_now_and_relaunch_never_wake_terminal_move_limits() {
    use tearleads_client::repos::intent_ops::{
        RecordIntentErrorCas, record_local_intent_error_cas,
    };
    use tearleads_client::repos::intents::LocalIntentLane;

    use crate::host_bridge::HostStoragePort;

    for (_, failure_code) in STRUCTURAL_LIMIT_CASES {
        for status in [
            LocalIntentSyncStatus::Blocked,
            LocalIntentSyncStatus::Denied,
        ] {
            let mut world = World::with_refused_move();
            let cur = world.queued_move(FOLDER).unwrap();
            assert!(
                record_local_intent_error_cas(
                    &mut HostStoragePort::new(world.host()),
                    &RecordIntentErrorCas {
                        lane: LocalIntentLane::ContainerMove,
                        subject_id: FOLDER,
                        expected_id: &cur.id,
                        expected_updated_at: &cur.updated_at,
                        sync_status: status,
                        failure_code: Some(failure_code),
                        last_error: "structural limit",
                        hold: Some(&LocalIntentHold::None),
                        now_iso: "2026-04-08T00:00:00.000Z",
                    },
                )
                .unwrap()
            );

            for params in [
                json!({}),
                json!({ "resetBackoff": true }),
                json!({ "retryItemId": FOLDER }),
                json!({ "retryItemId": FOLDER, "resetBackoff": true }),
            ] {
                let _ = world.call("syncRequestCrawl", &params);
                assert_eq!(world.run(), NOTHING, "{failure_code} {status:?} {params}");
            }
            world.set_session("bearer-renewed");
            assert_eq!(world.run(), NOTHING, "{failure_code} {status:?} renewed");
            world.relaunch();
            assert_eq!(world.run(), NOTHING, "{failure_code} {status:?} relaunch");
            let parked = world.queued_move(FOLDER).unwrap();
            assert_eq!(parked.sync_status, status, "{failure_code}");
            assert_eq!(parked.failure_code.as_deref(), Some(failure_code));
        }
    }
}

#[test]
fn sync_now_and_relaunch_never_wake_terminal_create_limits() {
    use tearleads_client::repos::intent_ops::get_local_intent;
    use tearleads_client::repos::intents::LocalIntentLane;

    use crate::host_bridge::HostStoragePort;
    use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED};

    for (wire_code, failure_code) in STRUCTURAL_LIMIT_CASES {
        let mut world = World::new();
        world.server.move_status = 409;
        world.server.refusal = json!({ "code": wire_code, "error": "limit" });
        let created = world.call(
            "createChildContainer",
            &json!({
                "parentId": FOLDER,
                "organizationId": ORG_ID,
                "name": "Limited",
                "runtimePeerSeed": RUNTIME_SEED,
            }),
        );
        let cid = created["container"]["id"].as_str().unwrap().to_owned();
        let _ = world.run();
        assert!(
            world
                .server
                .requests
                .iter()
                .any(|p| p.ends_with("/containers/with-metadata-document")),
            "{wire_code} create never reached server: {:?}",
            world.server.requests
        );
        let intent = get_local_intent(
            &mut HostStoragePort::new(world.host()),
            LocalIntentLane::ContainerCreate,
            &cid,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            intent.sync_status,
            LocalIntentSyncStatus::Blocked,
            "{wire_code}"
        );
        assert_eq!(
            intent.failure_code.as_deref(),
            Some(failure_code),
            "{wire_code}"
        );

        let before = world.server.requests.len();
        for params in [
            json!({}),
            json!({ "resetBackoff": true }),
            json!({ "retryItemId": cid }),
        ] {
            let _ = world.call("syncRequestCrawl", &params);
            let _ = world.run();
        }
        world.relaunch();
        let _ = world.run();
        assert!(
            !world.server.requests[before..]
                .iter()
                .any(|p| p.ends_with("/containers/with-metadata-document")),
            "{failure_code} create woke on syncNow/relaunch: {:?}",
            &world.server.requests[before..]
        );
    }
}

#[test]
fn sync_now_container_crawl_never_wakes_terminal_doc_limits() {
    use tearleads_client::repos::documents::{
        DocumentSyncFailure, get_document, set_document_sync_failure,
    };

    use crate::host_bridge::HostStoragePort;
    use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED};

    for (_, failure_code) in STRUCTURAL_LIMIT_CASES {
        let mut world = World::new();
        let note_id = format!("limited-note-{failure_code}");
        let _ = world.call(
            "saveDocument",
            &json!({
                "localId": note_id,
                "containerId": FOLDER,
                "organizationId": ORG_ID,
                "documentKind": "note",
                "title": "Limited",
                "text": "body",
                "runtimePeerSeed": RUNTIME_SEED,
            }),
        );
        assert!(
            set_document_sync_failure(
                &mut HostStoragePort::new(world.host()),
                "documents",
                &note_id,
                &DocumentSyncFailure::Failed {
                    code: Some(failure_code.to_owned()),
                    message: "limit".to_owned(),
                    attempted_at: "2026-04-08T00:00:00.000Z".to_owned(),
                },
                "2026-04-08T00:00:00.000Z",
            )
            .unwrap()
        );
        let before = world.server.requests.len();
        let _ = world.call("syncRequestCrawl", &json!({ "containerId": FOLDER }));
        let _ = world.run();
        assert!(
            !world.server.requests[before..]
                .iter()
                .any(|p| p == "/documents"),
            "{failure_code} doc woke on syncNow(containerId): {:?}",
            &world.server.requests[before..]
        );
        let doc = get_document(
            &mut HostStoragePort::new(world.host()),
            "documents",
            &note_id,
        )
        .unwrap()
        .unwrap();
        assert!(
            matches!(
                doc.sync_failure,
                DocumentSyncFailure::Failed { code: Some(ref c), .. } if c == failure_code
            ),
            "syncNow(containerId) cleared {failure_code}: {:?}",
            doc.sync_failure
        );
    }
}
