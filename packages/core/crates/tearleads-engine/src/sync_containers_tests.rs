#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::container_restorations::list_owed_container_restorations;
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, get_container, get_container_tombstone,
    record_container_tombstone, upsert_container,
};
use tearleads_client::repos::documents::{
    find_document_by_server_id, get_document, list_document_container_links, upsert_document,
};
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, list_owed_document_lane_containers,
};

use crate::sync::SyncError;
use crate::sync::containers::{
    ContainerLaneFailure, ContainerParentLaneRequest, crawl_container_document_lane,
    crawl_container_parent_lane, query_container_parent_lanes,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    FixedClock, TempTestDir, TestRng, open_chacha_db, read_document_head, seed_container,
    seed_document_stub,
};

fn make_container_summary(
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    restoration_id: Option<&str>,
) -> Value {
    json!({
        "id": id,
        "organizationId": org_id,
        "parentId": parent_id,
        "systemSlot": Value::Null,
        "metadataDocumentId": format!("meta-{id}"),
        "effectiveAccessLevel": "admin",
        "restorationId": restoration_id,
        "createdAt": "2026-04-01T00:00:00Z",
        "updatedAt": "2026-04-01T00:00:01Z",
    })
}

#[test]
fn parent_and_document_lanes_enforce_resumption_and_tombstone_fences() {
    let dir = TempTestDir::new("sync-containers-tombstones");
    let mut db = open_chacha_db(&dir, "containers.db", 0x31);
    let clock = FixedClock(1_765_000_000_000);

    // 1. ctr-deleted (Deleted) -> must NEVER resurrect, and no listing asks for it.
    // 2. ctr-revoked (AccessRevoked) -> a listing only asks for its signed state,
    //    with the server's restorationId as without it.
    let _ = record_container_tombstone(
        &mut db,
        "ctr-deleted",
        TombstoneReason::Deleted,
        "2026-04-01T00:00:00Z",
    )
    .unwrap();
    let _ = record_container_tombstone(
        &mut db,
        "ctr-revoked",
        TombstoneReason::AccessRevoked,
        "2026-04-01T00:00:00Z",
    )
    .unwrap();

    let forged_rid = "1".repeat(64);
    let valid_rid = "2".repeat(64);

    let page1 = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [
                    make_container_summary("ctr-live", "org-1", None, None),
                    make_container_summary("ctr-deleted", "org-1", None, Some(&forged_rid)),
                    make_container_summary("ctr-revoked", "org-1", None, None),
                ],
                "tombstones": [{
                    "containerId": "ctr-gone",
                    "parentId": Value::Null,
                    "reason": "deleted",
                    "updatedAt": "2026-04-01T00:00:02Z",
                }],
                "hasMore": false,
                "nextWatermark": { "updatedAt": "2026-04-01T00:00:02Z", "id": "ctr-live" },
            },
        }],
    });
    let page2 = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [
                    make_container_summary("ctr-revoked", "org-1", None, Some(&valid_rid)),
                ],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "updatedAt": "2026-04-01T00:00:05Z", "id": "ctr-revoked" },
            },
        }],
    });

    let mut http = ScriptedHttp::new(vec![json_resp(200, &page1), json_resp(200, &page2)]);
    let mut client = authed_client(&mut http, &clock);

    let out1 =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-1", "2026-04-01T00:00:03Z")
            .unwrap();
    assert_eq!(out1.hydrated_container_ids, vec!["ctr-live"]);
    assert_eq!(
        out1.fenced_container_ids,
        vec!["ctr-deleted", "ctr-revoked"]
    );
    assert!(out1.owes_restoration);
    let asked = list_owed_container_restorations(&mut db).unwrap();
    assert_eq!((asked.len(), &*asked[0].container_id), (1, "ctr-revoked"));
    assert_eq!(out1.tombstoned_container_ids, vec!["ctr-gone"]);
    assert!(get_container(&mut db, "ctr-live").unwrap().is_some());
    assert!(get_container(&mut db, "ctr-deleted").unwrap().is_none());
    assert!(get_container(&mut db, "ctr-revoked").unwrap().is_none());
    // Unsigned listing tombstones quarantine as AccessRevoked (never permanent Deleted!).
    let gone = get_container_tombstone(&mut db, "ctr-gone").unwrap();
    assert_eq!(gone.unwrap().reason, TombstoneReason::AccessRevoked);

    // DiscoveryLaneResumption.tla: owed document-lane revalidation recorded atomically
    // with parent watermark advance!
    assert_eq!(
        list_owed_document_lane_containers(&mut db).unwrap(),
        vec!["ctr-live"]
    );
    let wm = get_container_sync_watermark(&mut db, &ContainerSyncLane::Parent(None))
        .unwrap()
        .unwrap();
    assert_eq!(wm.watermark_id, "ctr-live");

    // Pass 2 lists ctr-revoked with a fresh restorationId, which lifts no fence.
    let out2 =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-2", "2026-04-01T00:00:06Z")
            .unwrap();
    assert_eq!(out2.hydrated_container_ids, Vec::<String>::new());
    assert_eq!(out2.fenced_container_ids, vec!["ctr-revoked"]);
    assert!(out2.owes_restoration);
    assert!(get_container(&mut db, "ctr-revoked").unwrap().is_none());
    let fence = get_container_tombstone(&mut db, "ctr-revoked").unwrap();
    assert!(!fence.unwrap().cleared);
}

#[test]
fn document_lane_discovers_unlinks_and_settles_owed_revalidation() {
    let dir = TempTestDir::new("sync-doc-lane");
    let mut db = open_chacha_db(&dir, "doc-lane.db", 0x32);
    let clock = FixedClock(1_765_000_000_000);

    let parent_page = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [make_container_summary("ctr-live", "org-1", None, None)],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "updatedAt": "2026-04-01T00:00:01Z", "id": "ctr-live" },
            },
        }],
    });
    let doc_page_1 = json!({
        "results": [{
            "laneId": "docs:ctr-live",
            "page": {
                "items": [
                    {
                        "id": "doc-1", "currentAccessEpoch": 2,
                        "currentAccessStateHash": "b".repeat(64), "effectiveAccessLevel": "write",
                        "linkedContainerIds": ["ctr-live"], "updateCount": 1,
                        "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:02Z",
                    },
                    {
                        "id": "doc-2", "currentAccessEpoch": 1,
                        "currentAccessStateHash": "c".repeat(64), "effectiveAccessLevel": "read",
                        "linkedContainerIds": ["ctr-live"], "updateCount": 1,
                        "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:03Z",
                    },
                ],
                "tombstones": [],
                "hasMore": true,
                "nextWatermark": { "updatedAt": "2026-04-01T00:00:03Z", "id": "doc-2" },
            },
        }],
    });
    let doc_page_2 = json!({
        "results": [{
            "laneId": "docs:ctr-live",
            "page": {
                "items": [],
                "tombstones": [{
                    "containerId": "ctr-live",
                    "documentId": "doc-2",
                    "updatedAt": "2026-04-01T00:00:04Z",
                }],
                "hasMore": false,
                "nextWatermark": { "updatedAt": "2026-04-01T00:00:04Z", "id": "doc-2" },
            },
        }],
    });

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &parent_page),
        json_resp(200, &doc_page_1),
        json_resp(200, &doc_page_2),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let _ =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-1", "2026-04-01T00:00:01Z")
            .unwrap();
    // The device has read `doc-2` in both folders.
    seed_document_stub(&mut db, "notes", "local-2", "doc-2");
    let mut read = get_document(&mut db, "notes", "local-2").unwrap().unwrap();
    "v1".clone_into(&mut read.snapshot_end_version);
    let _ = upsert_document(&mut db, &read).unwrap();
    read_document_head(&mut db, "notes", "doc-2", 1, &["ctr-live", "ctr-next"]);
    let doc_out = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-live",
        "notes",
        Some("rev-1"),
        "2026-04-01T00:00:05Z",
    )
    .unwrap();
    assert_eq!(doc_out.pages_fetched, 2);
    assert_eq!(doc_out.discovered_document_ids, vec!["doc-1", "doc-2"]);
    assert_eq!(doc_out.unplaced_document_ids, vec!["doc-2"]);
    assert!(doc_out.revalidation_settled);
    assert_eq!(
        list_owed_document_lane_containers(&mut db).unwrap(),
        Vec::<String>::new()
    );

    let doc1 = find_document_by_server_id(&mut db, "notes", "doc-1")
        .unwrap()
        .unwrap();
    let links = ["doc-1", "doc-2"].map(|id| list_document_container_links(&mut db, id).unwrap());
    // The tombstone hides the note, and only a head takes the link away.
    assert_eq!(links, [vec!["ctr-live"], vec!["ctr-live", "ctr-next"]]);
    assert_eq!(doc1.document_id.as_deref(), Some("doc-1"));
    let doc2 = find_document_by_server_id(&mut db, "notes", "doc-2")
        .unwrap()
        .unwrap();
    let shown = list_shown_document_container_links(&mut db, "doc-2").unwrap();
    assert_eq!(shown, ["ctr-next"]);
    read_document_head(&mut db, "notes", "doc-2", 2, &["ctr-next"]);
    let links = list_document_container_links(&mut db, "doc-2").unwrap();
    assert_eq!(links, ["ctr-next"]);
    assert_eq!(doc2.document_id.as_deref(), Some("doc-2"));
}

#[test]
fn standalone_404_never_tears_down_container_without_parent_tombstone() {
    let dir = TempTestDir::new("sync-container-404");
    let mut db = open_chacha_db(&dir, "container-404.db", 0x33);
    let clock = FixedClock(1_765_000_000_000);

    upsert_container(
        &mut db,
        &ContainerRecord {
            id: "ctr-target".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: Some("meta-target".to_owned()),
            system_slot: None,
            display_name: None,
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )
    .unwrap();

    let bare_404 = json!({
        "results": [{
            "laneId": "docs:ctr-target",
            "failure": { "status": 404, "error": "gateway route missing" },
        }],
    });
    let auth_404 = json!({
        "results": [{
            "laneId": "docs:ctr-target",
            "failure": {
                "status": 404,
                "code": "container_not_found",
                "error": "deleted on server",
            },
        }],
    });

    let mut http = ScriptedHttp::new(vec![json_resp(200, &bare_404), json_resp(200, &auth_404)]);
    let mut client = authed_client(&mut http, &clock);

    let out_bare = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-target",
        "notes",
        None,
        "2026-04-01T00:00:01Z",
    )
    .unwrap();
    assert_eq!(
        out_bare.lane_failure,
        Some(ContainerLaneFailure {
            status: 404,
            code: None,
            error: "gateway route missing".to_owned(),
        })
    );
    assert!(
        get_container(&mut db, "ctr-target").unwrap().is_some(),
        "bare 404 must NEVER tear down local container"
    );
    assert!(
        get_container_tombstone(&mut db, "ctr-target")
            .unwrap()
            .is_none()
    );

    let out_auth = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-target",
        "notes",
        None,
        "2026-04-01T00:00:02Z",
    )
    .unwrap();
    assert_eq!(
        out_auth
            .lane_failure
            .as_ref()
            .and_then(|f| f.code.as_deref()),
        Some("container_not_found")
    );
    // Standalone `404 container_not_found` on a document lane must NOT tear down
    // the local container without an explicit parent-lane tombstone (billing-purged
    // org containers return 404 with tombstones deliberately omitted so local
    // folders survive until replacement recovery).
    assert!(
        get_container(&mut db, "ctr-target").unwrap().is_some(),
        "standalone 404 container_not_found on document lane must preserve local container"
    );
    assert!(
        get_container_tombstone(&mut db, "ctr-target")
            .unwrap()
            .is_none(),
        "standalone 404 container_not_found must not install a tombstone fence"
    );
}

fn make_doc_lane_single_item(epoch: i64, hash_char: &str, level: &str) -> Value {
    json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-ep",
                    "currentAccessEpoch": epoch,
                    "currentAccessStateHash": hash_char.repeat(64),
                    "effectiveAccessLevel": level,
                    "linkedContainerIds": ["ctr-1"],
                    "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z",
                    "updatedAt": "2026-04-01T00:00:02Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": Value::Null,
            },
        }],
    })
}

#[test]
fn lane_queries_refuse_unexpected_or_missing_lanes_mismatched_parent_and_stale_doc_epoch() {
    let dir = TempTestDir::new("sync-lane-validation");
    let mut db = open_chacha_db(&dir, "lane-val.db", 0x34);
    let clock = FixedClock(1_765_000_000_000);

    let wrong_lane_resp = json!({
        "results": [{
            "laneId": "parent:wrong",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null },
        }],
    });
    let missing_lane_resp = json!({
        "results": [{
            "laneId": "root",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null },
        }],
    });
    let wrong_parent_resp = json!({
        "results": [{
            "laneId": "parent:parent-a", // Root-lane parent checks live in `executor_tests.rs`.
            "page": {
                "items": [make_container_summary("ctr-sneaky", "org-1", Some("other-parent"), None)],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": Value::Null,
            },
        }],
    });
    let doc_newer = make_doc_lane_single_item(5, "5", "admin");
    let doc_stale = make_doc_lane_single_item(2, "2", "read");

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &wrong_lane_resp),
        json_resp(200, &missing_lane_resp),
        json_resp(200, &wrong_parent_resp),
        json_resp(200, &doc_newer),
        json_resp(200, &doc_stale),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        crawl_container_parent_lane(&mut db, &mut client, None, "r1", "2026-04-01T00:00:00Z"),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_container_parent_lanes(
            &mut client,
            &[
                ContainerParentLaneRequest {
                    lane_id: "root".to_owned(),
                    parent_id: None,
                    watermark: None,
                    limit: Some(10),
                    ids_only: false,
                },
                ContainerParentLaneRequest {
                    lane_id: "parent:c1".to_owned(),
                    parent_id: Some("c1".to_owned()),
                    watermark: None,
                    limit: Some(10),
                    ids_only: false,
                },
            ],
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        crawl_container_parent_lane(
            &mut db,
            &mut client,
            Some("parent-a"),
            "r2",
            "2026-04-01T00:00:00Z"
        ),
        Err(SyncError::Protocol(_))
    ));

    seed_container(&mut db, "ctr-1", "org-1", None, true);
    for is_read in [true, false] {
        let _ = crawl_container_document_lane(
            &mut db,
            &mut TestRng(7),
            &mut client,
            "ctr-1",
            "notes",
            None,
            "2026-04-01T00:00:03Z",
        )
        .unwrap();
        if is_read {
            read_document_head(&mut db, "notes", "doc-ep", 5, &["ctr-1"]);
        }
    }
    let doc = find_document_by_server_id(&mut db, "notes", "doc-ep")
        .unwrap()
        .unwrap();
    assert_eq!(doc.access_epoch, 5);
    assert_eq!(doc.access_state_hash.as_deref(), Some("mh-5"));
    assert_eq!(doc.effective_access_level, "admin");
}
