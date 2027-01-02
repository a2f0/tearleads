#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, list_local_intents_by_lane_status,
    upsert_local_intent,
};

use super::sync_document_voids_tests::{
    crawl_notes, query_doc_container_links, test_doc_lane_item, test_lane_page_resp,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::sync::SyncError;
use crate::sync::containers::{
    ContainerDocumentLaneRequest, ContainerParentLaneRequest, MAX_CONTAINER_READ_BATCH_LIMIT,
    MAX_CONTAINER_READ_LANES, crawl_container_parent_lane, query_container_document_lanes,
    query_container_parent_lanes,
};
use crate::sync::crawl::containers::rows_per_lane;
use crate::test_support::{
    FixedClock, TempTestDir, open_chacha_db, read_document_head, seed_document_stub,
    seed_unlisted_container,
};

#[test]
fn container_lane_wire_refuses_pages_that_were_not_asked_for() {
    let clock = FixedClock(1_765_000_000_000);
    let full = test_lane_page_resp("root", &json!([]), &json!([]));
    let ids = json!({ "items": [], "hasMore": false, "nextWatermark": null });
    let ids = json!({ "results": [{ "laneId": "root", "idsPage": ids }] });
    let twice = json!({ "results": [full["results"][0], full["results"][0]] });
    for (ids_only, answer, why) in [
        (true, &full, "received full page for idsOnly parent lane"),
        (false, &ids, "received idsPage for non-idsOnly parent lane"),
        (
            false,
            &twice,
            "duplicate laneId in parent-lanes response: root",
        ),
    ] {
        let mut http = ScriptedHttp::new(vec![json_resp(200, answer)]);
        let root = ContainerParentLaneRequest {
            lane_id: "root".to_owned(),
            parent_id: None,
            watermark: None,
            limit: Some(10),
            ids_only,
        };
        let mut client = authed_client(&mut http, &clock);
        let refused = query_container_parent_lanes(&mut client, &[root]).unwrap_err();
        assert!(refused.to_string().contains(why), "{refused}");
    }

    let mut heads = test_lane_page_resp("docs:ctr-1", &json!([]), &json!([]));
    heads["results"][0]["page"]["heads"] = json!([]);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &heads)]);
    let lanes = [document_lane("docs:ctr-1", "ctr-1")];
    let mut client = authed_client(&mut http, &clock);
    let refused = query_container_document_lanes(&mut client, &lanes).unwrap_err();
    assert!(refused.to_string().contains("must not return heads"));
}

/// The server refuses a request for more rows than that.
#[test]
fn the_lanes_of_one_request_share_its_rows() {
    for lanes in 1..=MAX_CONTAINER_READ_LANES {
        let rows = rows_per_lane(lanes);
        let all = u32::try_from(lanes).unwrap() * rows;
        assert!(
            rows >= 1 && all <= MAX_CONTAINER_READ_BATCH_LIMIT,
            "{lanes}"
        );
    }
}

#[test]
fn document_lane_refuses_unlinked_container_and_local_id_collision() {
    let dir = TempTestDir::new("lane-shape-guards");
    let mut db = open_chacha_db(&dir, "lane-g.db", 0x5c);
    let clock = FixedClock(1_765_000_000_000);
    let doc_item = |id: &str, links: &[&str]| {
        test_doc_lane_item(id, 1, "1", "read", links, "2026-04-01T00:00:00Z")
    };
    let page = |items: &serde_json::Value| {
        json_resp(200, &test_lane_page_resp("docs:ctr-1", items, &json!([])))
    };
    let mut http = ScriptedHttp::new(vec![
        page(&json!([doc_item("doc-unlinked", &["ctr-other"])])),
        page(&json!([
            doc_item("loc-clash", &["ctr-1"]),
            doc_item("doc-sibling-ok", &["ctr-1"]),
        ])),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        crawl_notes(&mut db, &mut client, "ctr-1", "2026-04-01T00:00:00Z"),
        Err(SyncError::Protocol(_))
    ));

    seed_document_stub(&mut db, "notes", "loc-clash", "doc-different");
    let clash_out = crawl_notes(&mut db, &mut client, "ctr-1", "2026-04-01T00:00:01Z").unwrap();
    assert_eq!(clash_out.discovered_document_ids, vec!["doc-sibling-ok"]);
    assert_eq!(
        get_document(&mut db, "notes", "loc-clash")
            .unwrap()
            .unwrap()
            .document_id
            .as_deref(),
        Some("doc-different")
    );
}

#[test]
fn document_lane_preserves_container_links_on_stale_access_epoch() {
    let dir = TempTestDir::new("lane-stale-links");
    let mut db = open_chacha_db(&dir, "lane-sl.db", 0x5f);
    let clock = FixedClock(1_765_000_000_000);
    let fresh_links_doc = test_lane_page_resp(
        "docs:ctr-1",
        &json!([test_doc_lane_item(
            "doc-ep-links",
            5,
            "5",
            "admin",
            &["ctr-1", "ctr-2"],
            "2026-04-01T00:00:01Z",
        )]),
        &json!([]),
    );
    let stale_links_doc = test_lane_page_resp(
        "docs:ctr-1",
        &json!([test_doc_lane_item(
            "doc-ep-links",
            2,
            "2",
            "read",
            &["ctr-1"],
            "2026-04-01T00:00:02Z",
        )]),
        &json!([]),
    );
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fresh_links_doc),
        json_resp(200, &stale_links_doc),
    ]);
    let mut client = authed_client(&mut http, &clock);

    // The head at epoch 5 links to ["ctr-1", "ctr-2"]; stale epoch 2 MUST NOT drop "ctr-2"!
    let _ = crawl_notes(&mut db, &mut client, "ctr-1", "2026-04-01T00:00:02Z").unwrap();
    read_document_head(&mut db, "notes", "doc-ep-links", 5, &["ctr-1", "ctr-2"]);
    let _ = crawl_notes(&mut db, &mut client, "ctr-1", "2026-04-01T00:00:03Z").unwrap();
    assert_eq!(
        query_doc_container_links(&mut db, "doc-ep-links"),
        vec!["ctr-1".to_owned(), "ctr-2".to_owned()]
    );
}

#[test]
fn lane_tombstones_and_pull_batch_refuse_cross_lane_and_unrequested_ids() {
    let dir = TempTestDir::new("cross-lane-tomb");
    let mut db = open_chacha_db(&dir, "clt.db", 0x5e);
    let clock = FixedClock(1_765_000_000_000);
    // Root-lane shared-subfolder & same-page parent guards live in `executor_tests.rs`.
    let bad_parent_tomb = test_lane_page_resp(
        "parent:parent-a",
        &json!([]),
        &json!([{
            "containerId": "ctr-child",
            "parentId": "ctr-other-parent",
            "reason": "deleted",
            "updatedAt": "2026-04-01T00:00:00Z",
        }]),
    );
    let bad_doc_tomb = test_lane_page_resp(
        "docs:ctr-1",
        &json!([]),
        &json!([{
            "containerId": "ctr-victim",
            "documentId": "doc-x",
            "updatedAt": "2026-04-01T00:00:00Z",
        }]),
    );
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &bad_parent_tomb),
        json_resp(200, &bad_doc_tomb),
    ]);
    let mut client = authed_client(&mut http, &clock);
    assert!(matches!(
        crawl_container_parent_lane(
            &mut db,
            &mut client,
            Some("parent-a"),
            "r1",
            "2026-04-01T00:00:00Z"
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        crawl_notes(&mut db, &mut client, "ctr-1", "2026-04-01T00:00:00Z"),
        Err(SyncError::Protocol(_))
    ));
}

/// Otherwise a crawl would never end, or would miss what follows.
#[test]
fn a_lane_refuses_another_page_that_starts_nowhere_or_at_the_same_place() {
    let dir = TempTestDir::new("lane-paging");
    let mut db = open_chacha_db(&dir, "lane-p.db", 0x5a);
    let clock = FixedClock(1_765_000_000_000);
    let now = "2026-04-01T00:00:00Z";
    let mut crawl = |kind: &str, pages: [(bool, &Value); 2]| {
        let lane = if kind == "parent" {
            "parent:parent-a"
        } else {
            "docs:ctr-1"
        };
        let pages = pages.map(|(has_more, mark)| {
            let mut answer = test_lane_page_resp(lane, &json!([]), &json!([]));
            answer["results"][0]["page"]["hasMore"] = json!(has_more);
            answer["results"][0]["page"]["nextWatermark"] = mark.clone();
            json_resp(200, &answer)
        });
        let mut http = ScriptedHttp::new(pages.into());
        let mut client = authed_client(&mut http, &clock);
        if kind == "parent" {
            crawl_container_parent_lane(&mut db, &mut client, Some("parent-a"), "r1", now)
                .map(|crawled| crawled.pages_fetched)
        } else {
            crawl_notes(&mut db, &mut client, "ctr-1", now).map(|crawled| crawled.pages_fetched)
        }
    };
    for (kind, id) in [("parent", "ctr-9"), ("document", "doc-9")] {
        let mark = json!({ "id": id, "updatedAt": now });
        let mut refused = |pages| crawl(kind, pages).unwrap_err().to_string();
        let nowhere = refused([(true, &Value::Null), (false, &Value::Null)]);
        assert!(
            nowhere.contains(&format!(
                "{kind} lane returned hasMore: true without nextWatermark"
            )),
            "{nowhere}"
        );
        let same = refused([(true, &mark), (true, &mark)]);
        assert!(
            same.contains(&format!(
                "{kind} lane watermark failed to advance across pages"
            )),
            "{same}"
        );
    }
    // The last page may name the place again, as no other one is read from there.
    let mark = json!({ "id": "doc-10", "updatedAt": "2026-04-01T00:00:01Z" });
    let pages = crawl("document", [(true, &mark), (false, &mark)]).unwrap();
    assert_eq!(pages, 2);
}

/// The first page of the documents of a folder.
pub(crate) fn document_lane(lane_id: &str, container_id: &str) -> ContainerDocumentLaneRequest {
    ContainerDocumentLaneRequest {
        lane_id: lane_id.to_owned(),
        container_id: container_id.to_owned(),
        watermark: None,
        limit: Some(10),
    }
}

fn seed_pending_move_intent(db: &mut impl StoragePort, container_id: &str) {
    upsert_local_intent(
        db,
        &LocalIntentRecord::new(
            &format!("intent-move-{container_id}"),
            LocalIntentLane::ContainerMove,
            "container.move",
            container_id,
            "ctr-dest",
            "2026-04-01T00:00:00Z",
        ),
    )
    .unwrap();
}

#[test]
fn unsigned_tombstone_quarantines_descendants_preserves_intents_and_marks_restore_nothing() {
    let dir = TempTestDir::new("quarantine-and-replay");
    let mut db = open_chacha_db(&dir, "qr.db", 0x60);
    let clock = FixedClock(1_765_000_000_000);
    seed_unlisted_container(&mut db, "ctr-root", None);
    seed_unlisted_container(&mut db, "ctr-child", Some("ctr-root"));
    seed_pending_move_intent(&mut db, "ctr-root");

    let r1 = "a".repeat(64);
    let r2 = "b".repeat(64);
    let revoke_page = |ts: &str| {
        test_lane_page_resp(
            "root",
            &json!([]),
            &json!([{
                "containerId": "ctr-root",
                "parentId": null,
                "reason": "deleted",
                "updatedAt": ts,
            }]),
        )
    };
    let restore_page = |rid: &str, ts: &str| {
        test_lane_page_resp(
            "root",
            &json!([{
                "id": "ctr-root",
                "organizationId": "org-1",
                "parentId": null,
                "systemSlot": null,
                "metadataDocumentId": "meta-ctr-root",
                "effectiveAccessLevel": "admin",
                "restorationId": rid,
                "createdAt": "2026-04-01T00:00:00Z",
                "updatedAt": ts,
            }]),
            &json!([]),
        )
    };
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &revoke_page("2026-04-01T00:00:01Z")),
        json_resp(200, &restore_page(&r1, "2026-04-01T00:00:02Z")),
        json_resp(200, &revoke_page("2026-04-01T00:00:03Z")),
        json_resp(200, &restore_page(&r1, "2026-04-01T00:00:04Z")),
        json_resp(200, &restore_page(&r2, "2026-04-01T00:00:05Z")),
    ]);
    let mut client = authed_client(&mut http, &clock);

    // 1. Unsigned listing tombstone fences BOTH root and child as AccessRevoked & preserves intents!
    let _ =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-1", "2026-04-01T00:00:01Z")
            .unwrap();
    for id in ["ctr-root", "ctr-child"] {
        let fence = get_container_tombstone(&mut db, id).unwrap().unwrap();
        assert_eq!(fence.reason, TombstoneReason::AccessRevoked, "{id}");
    }
    let pending_move_count = |db: &mut tearleads_sqlite::NativeSqliteConnection| {
        list_local_intents_by_lane_status(
            db,
            LocalIntentLane::ContainerMove,
            LocalIntentSyncStatus::Pending,
        )
        .unwrap()
        .len()
    };
    assert_eq!(
        pending_move_count(&mut db),
        1,
        "LocalWorkSurvives: unsigned quarantine MUST retain local_intents"
    );

    // 2–4. Fresh r1 (`rev-2`), second revocation (`rev-3`, tombstone only), replayed r1 (`rev-4`),
    // and fresh r2 (`rev-5`) all keep `ctr-root` fenced; unsent move survives.
    for (rev, ts, expect_fenced) in [
        ("rev-2", "2026-04-01T00:00:02Z", true),
        ("rev-3", "2026-04-01T00:00:03Z", false),
        ("rev-4", "2026-04-01T00:00:04Z", true),
        ("rev-5", "2026-04-01T00:00:05Z", true),
    ] {
        let out = crawl_container_parent_lane(&mut db, &mut client, None, rev, ts).unwrap();
        if expect_fenced {
            assert_eq!(out.fenced_container_ids, vec!["ctr-root"], "{rev}");
            assert!(
                get_container(&mut db, "ctr-root").unwrap().is_none(),
                "{rev}"
            );
        }
    }
    assert_eq!(pending_move_count(&mut db), 1);
}
