#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, SqlQuery, StoragePort};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::container_restorations::list_owed_container_restorations;
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, delete_containers_cascade, get_container,
    get_container_tombstone, quarantine_containers_discovery, record_container_tombstone,
    upsert_container,
};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, list_owed_document_lane_containers,
    request_document_lane_revalidations,
};

use crate::sync::SyncError;
use crate::sync::containers::{
    ContainerDocumentLaneRequest, crawl_container_document_lane, crawl_container_parent_lane,
    query_container_document_lanes,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn seed_ctr(db: &mut impl StoragePort, id: &str, parent_id: Option<&str>) {
    upsert_container(
        db,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: parent_id.map(str::to_owned),
            metadata_document_id: Some(format!("meta-{id}")),
            system_slot: None,
            display_name: None,
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: parent_id.is_none(),
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )
    .unwrap();
}

fn lane_page(lane_id: &str, items: &Value, tombstones: &Value) -> HttpResponse {
    json_resp(
        200,
        &json!({
            "results": [{
                "laneId": lane_id,
                "page": {
                    "items": items,
                    "tombstones": tombstones,
                    "hasMore": false,
                    "nextWatermark": null,
                },
            }],
        }),
    )
}

fn items_page(lane_id: &str, items: &[Value]) -> HttpResponse {
    lane_page(lane_id, &Value::Array(items.to_vec()), &json!([]))
}

fn tombs_page(lane_id: &str, tombs: &[Value]) -> HttpResponse {
    lane_page(lane_id, &json!([]), &Value::Array(tombs.to_vec()))
}

fn ctr(id: &str, parent: Option<&str>, rid: Option<&str>, ts: &str) -> Value {
    json!({
        "id": id,
        "organizationId": "org-1",
        "parentId": parent,
        "systemSlot": null,
        "metadataDocumentId": format!("meta-{id}"),
        "effectiveAccessLevel": "admin",
        "restorationId": rid,
        "createdAt": "2026-04-01T00:00:00Z",
        "updatedAt": ts,
    })
}

fn tomb(id: &str, parent: Option<&str>, reason: &str, ts: &str) -> Value {
    json!({ "containerId": id, "parentId": parent, "reason": reason, "updatedAt": ts })
}

#[test]
fn quarantine_terminates_on_cyclic_parent_graph_and_fences_cycle() {
    let dir = TempTestDir::new("quarantine-cycle");
    let mut db = open_chacha_db(&dir, "cycle.db", 0x61);
    seed_ctr(&mut db, "ctr-a", Some("ctr-b"));
    seed_ctr(&mut db, "ctr-b", Some("ctr-a"));

    let mut quarantined =
        quarantine_containers_discovery(&mut db, &[("ctr-a", "2026-04-01T00:00:01Z")]).unwrap();
    quarantined.sort();
    assert_eq!(quarantined, vec!["ctr-a".to_owned(), "ctr-b".to_owned()]);
    assert!(get_container(&mut db, "ctr-a").unwrap().is_none());
    assert!(get_container(&mut db, "ctr-b").unwrap().is_none());
    assert_eq!(
        get_container_tombstone(&mut db, "ctr-a")
            .unwrap()
            .unwrap()
            .reason,
        TombstoneReason::AccessRevoked
    );
    assert_eq!(
        get_container_tombstone(&mut db, "ctr-b")
            .unwrap()
            .unwrap()
            .reason,
        TombstoneReason::AccessRevoked
    );
}

/// A removed folder's own listing is not asked for, and one that comes anyway is
/// not taken in.
#[test]
fn listings_show_no_removed_folder_whatever_mark_they_carry() {
    let dir = TempTestDir::new("quarantine-marks");
    let mut db = open_chacha_db(&dir, "marks.db", 0x62);
    let clock = FixedClock(1_765_000_000_000);
    seed_ctr(&mut db, "ctr-root", None);
    seed_ctr(&mut db, "ctr-child", Some("ctr-root"));
    seed_ctr(&mut db, "ctr-live", None);
    let _ = record_container_tombstone(
        &mut db,
        "ctr-del",
        TombstoneReason::Deleted,
        "2026-04-01T00:00:00Z",
    )
    .unwrap();

    let (r1, r2) = ("a".repeat(64), "b".repeat(64));
    let t = "2026-04-01T00:00:01Z";
    let mut http = ScriptedHttp::new(vec![
        tombs_page("root", &[tomb("ctr-root", None, "deleted", t)]),
        items_page("root", &[ctr("ctr-root", None, Some(&r1), t)]),
        // Seen for the first time as a removal, and then listed.
        tombs_page(
            "parent:ctr-live",
            &[tomb("ctr-first", Some("ctr-live"), "access_revoked", t)],
        ),
        items_page(
            "parent:ctr-live",
            &[
                ctr("ctr-first", Some("ctr-live"), Some(&r1), t),
                ctr("ctr-del", Some("ctr-live"), Some(&r1), t),
            ],
        ),
        tombs_page("root", &[tomb("ctr-root", None, "access_revoked", t)]),
        items_page("root", &[ctr("ctr-root", None, Some(&r2), t)]),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let mut crawl = |parent: Option<&str>, rev: &str| {
        crawl_container_parent_lane(&mut db, &mut client, parent, rev, t).unwrap()
    };

    let _ = crawl(None, "rev-1");
    assert_eq!(crawl(Some("ctr-root"), "rev-1").pages_fetched, 0);
    let root_again = crawl(None, "rev-2");
    let _ = crawl(Some("ctr-live"), "rev-3");
    let first_again = crawl(Some("ctr-live"), "rev-4");
    let _ = crawl(None, "rev-5");
    let root_third = crawl(None, "rev-6");
    drop(crawl);
    for (listed, fenced) in [
        (&root_again, vec!["ctr-root"]),
        (&first_again, vec!["ctr-first", "ctr-del"]),
        (&root_third, vec!["ctr-root"]),
    ] {
        assert_eq!(listed.hydrated_container_ids, Vec::<String>::new());
        assert_eq!(listed.fenced_container_ids, fenced);
        assert!(listed.owes_restoration);
    }
    for id in ["ctr-root", "ctr-child", "ctr-first", "ctr-del"] {
        assert!(get_container(&mut db, id).unwrap().is_none(), "{id}");
    }
    // The deleted folder is not asked for. Each question is about the last removal.
    let asked: Vec<(String, i64)> = list_owed_container_restorations(&mut db)
        .unwrap()
        .into_iter()
        .map(|owed| (owed.container_id, owed.generation))
        .collect();
    assert_eq!(
        asked,
        [("ctr-first".to_owned(), 1), ("ctr-root".to_owned(), 2)]
    );
}

#[test]
fn quarantined_document_lane_skips_http_and_wire_rejects_duplicate_container_ids() {
    let dir = TempTestDir::new("quarantine-doc-lane");
    let mut db = open_chacha_db(&dir, "doc-q.db", 0x63);
    let clock = FixedClock(1_765_000_000_000);

    let _ = record_container_tombstone(
        &mut db,
        "ctr-fenced",
        TombstoneReason::AccessRevoked,
        "2026-04-01T00:00:00Z",
    )
    .unwrap();
    request_document_lane_revalidations(
        &mut db,
        &[DocumentLaneRevalidation {
            container_id: "ctr-fenced".to_owned(),
            revision: "rev-owed".to_owned(),
            requested_at: "2026-04-01T00:00:00Z".to_owned(),
        }],
    )
    .unwrap();
    let mut empty_http = ScriptedHttp::new(Vec::new());
    let mut empty_client = authed_client(&mut empty_http, &clock);
    let fenced_out = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut empty_client,
        "ctr-fenced",
        "notes",
        Some("rev-owed"),
        "2026-04-01T00:00:01Z",
    )
    .unwrap();
    assert_eq!(fenced_out.pages_fetched, 0);
    assert!(!fenced_out.revalidation_settled);
    assert_eq!(
        list_owed_document_lane_containers(&mut db).unwrap(),
        vec!["ctr-fenced"]
    );

    let dup_err = query_container_document_lanes(
        &mut empty_client,
        &[
            ContainerDocumentLaneRequest {
                lane_id: "lane-1".to_owned(),
                container_id: "ctr-dup".to_owned(),
                watermark: None,
                limit: Some(10),
                heads_only: false,
            },
            ContainerDocumentLaneRequest {
                lane_id: "lane-2".to_owned(),
                container_id: "ctr-dup".to_owned(),
                watermark: None,
                limit: Some(10),
                heads_only: false,
            },
        ],
        None,
    )
    .unwrap_err();
    assert!(matches!(dup_err, SyncError::Protocol(_)));
    let empty_id_err = query_container_document_lanes(
        &mut empty_client,
        &[ContainerDocumentLaneRequest {
            lane_id: "lane-1".to_owned(),
            container_id: String::new(),
            watermark: None,
            limit: Some(10),
            heads_only: false,
        }],
        None,
    )
    .unwrap_err();
    assert!(matches!(empty_id_err, SyncError::Protocol(_)));
    assert_eq!(empty_http.seen.len(), 0);
}

#[test]
fn document_lane_never_resurrects_terminally_purged_document() {
    let dir = TempTestDir::new("quarantine-doc-purge");
    let mut db = open_chacha_db(&dir, "doc-p.db", 0x64);
    let clock = FixedClock(1_765_000_000_000);

    let _ = record_document_purge_checkpoint(
        &mut db,
        &DocumentPurgeCheckpoint {
            document_id: "doc-purged".to_owned(),
            organization_id: "org-1".to_owned(),
            document_manifest_hash: "1".repeat(64),
            purge_event_hash: "2".repeat(64),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    let doc_page = lane_page(
        "docs:ctr-live",
        &json!([
            {
                "id": "doc-purged", "currentAccessEpoch": 1,
                "currentAccessStateHash": "a".repeat(64), "effectiveAccessLevel": "admin",
                "linkedContainerIds": ["ctr-live"], "updateCount": 1,
                "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:02Z",
            },
            {
                "id": "doc-alive", "currentAccessEpoch": 1,
                "currentAccessStateHash": "b".repeat(64), "effectiveAccessLevel": "read",
                "linkedContainerIds": ["ctr-live"], "updateCount": 1,
                "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:02Z",
            },
        ]),
        &json!([{
            "containerId": "ctr-live",
            "documentId": "doc-never-local",
            "updatedAt": "2026-04-01T00:00:02Z",
        }]),
    );
    let mut http = ScriptedHttp::new(vec![doc_page]);
    let mut client = authed_client(&mut http, &clock);
    let live_out = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-live",
        "notes",
        None,
        "2026-04-01T00:00:03Z",
    )
    .unwrap();
    assert_eq!(live_out.discovered_document_ids, vec!["doc-alive"]);
    assert_eq!(live_out.unplaced_document_ids, Vec::<String>::new());
    assert!(
        find_document_by_server_id(&mut db, "notes", "doc-purged")
            .unwrap()
            .is_none()
    );
    assert!(
        find_document_by_server_id(&mut db, "notes", "doc-alive")
            .unwrap()
            .is_some()
    );
}

#[test]
fn root_lane_live_parent_with_same_page_child_tombstone_fences_descendants() {
    let dir = TempTestDir::new("same-page-child-tomb");
    let mut db = open_chacha_db(&dir, "tomb.db", 0x6a);
    let clock = FixedClock(1_765_000_000_000);
    for (id, p) in [
        ("ctr-root", None),
        ("ctr-child", Some("ctr-root")),
        ("ctr-grand", Some("ctr-child")),
    ] {
        seed_ctr(&mut db, id, p);
    }
    let t = "2026-04-01T00:00:02Z";
    let mut http = ScriptedHttp::new(vec![
        lane_page(
            "root",
            &json!([ctr("ctr-root", None, None, t)]),
            &json!([tomb("ctr-child", Some("ctr-root"), "access_revoked", t)]),
        ),
        items_page(
            "parent:ctr-child",
            &[ctr("ctr-grand", Some("ctr-child"), None, t)],
        ),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let _ = crawl_container_parent_lane(&mut db, &mut client, None, "rev-1", t).unwrap();
    assert!(get_container(&mut db, "ctr-root").unwrap().is_some());
    assert!(get_container(&mut db, "ctr-child").unwrap().is_none());
    let stale =
        crawl_container_parent_lane(&mut db, &mut client, Some("ctr-child"), "rev-2", t).unwrap();
    assert_eq!(stale.hydrated_container_ids, Vec::<String>::new());
    assert!(get_container(&mut db, "ctr-grand").unwrap().is_none());
}

/// Nothing writes such a marker any more, but earlier builds left some.
#[test]
fn explicit_delete_cascade_removes_markers_of_earlier_builds() {
    let dir = TempTestDir::new("delete-cascade-marker");
    let mut db = open_chacha_db(&dir, "del-m.db", 0x68);
    seed_ctr(&mut db, "ctr-root", None);
    seed_ctr(&mut db, "ctr-desc", Some("ctr-root"));
    let mut markers = |sql: &str| {
        let query = SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        };
        db.exec(&query).unwrap().rows.len()
    };
    let _ = markers(
        r#"INSERT INTO "container_sync_watermarks" (lane_kind, lane_id,
             watermark_updated_at, watermark_id, cursor_format, updated_at)
           VALUES ('container_quarantine_parent', 'ctr-desc', '1:1', 'ctr-root', 2, 'then')"#,
    );
    let left = r#"SELECT 1 AS found FROM "container_sync_watermarks"
                  WHERE lane_kind = 'container_quarantine_parent'"#;
    assert_eq!(markers(left), 1);
    delete_containers_cascade(&mut db, &["ctr-desc"]).unwrap();
    let query = SqlQuery {
        sql: left.to_owned(),
        bindings: Vec::new(),
    };
    assert_eq!(db.exec(&query).unwrap().rows.len(), 0);
}
