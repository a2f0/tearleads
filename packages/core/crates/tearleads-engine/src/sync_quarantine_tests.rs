#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, StoragePort};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, get_container, get_container_tombstone,
    quarantine_containers_discovery, record_container_tombstone, upsert_container,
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
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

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

fn ctr_item(id: &str, parent_id: Option<&str>, rid: Option<&str>, ts: &str) -> Value {
    json!({
        "id": id,
        "organizationId": "org-1",
        "parentId": parent_id,
        "systemSlot": null,
        "metadataDocumentId": format!("meta-{id}"),
        "effectiveAccessLevel": "admin",
        "restorationId": rid,
        "createdAt": "2026-04-01T00:00:00Z",
        "updatedAt": ts,
    })
}

fn build_descendant_restore_script(r1: &str, r2: &str) -> Vec<HttpResponse> {
    let empty = json!([]);
    vec![
        lane_page(
            "root",
            &empty,
            &json!([{ "containerId": "ctr-root", "parentId": null, "reason": "deleted", "updatedAt": "2026-04-01T00:00:01Z" }]),
        ),
        lane_page(
            "root",
            &json!([ctr_item("ctr-root", None, Some(r1), "2026-04-01T00:00:02Z")]),
            &empty,
        ),
        lane_page(
            "parent:ctr-root",
            &json!([
                ctr_item("ctr-child", Some("ctr-root"), None, "2026-04-01T00:00:03Z"),
                ctr_item("ctr-del", Some("ctr-root"), None, "2026-04-01T00:00:03Z"),
            ]),
            &empty,
        ),
        lane_page(
            "parent:ctr-child",
            &json!([ctr_item(
                "ctr-grand",
                Some("ctr-child"),
                None,
                "2026-04-01T00:00:04Z"
            )]),
            &empty,
        ),
        lane_page(
            "parent:ctr-root",
            &empty,
            &json!([{ "containerId": "ctr-child", "parentId": "ctr-root", "reason": "access_revoked", "updatedAt": "2026-04-01T00:00:05Z" }]),
        ),
        lane_page(
            "parent:ctr-root",
            &json!([ctr_item(
                "ctr-child",
                Some("ctr-root"),
                None,
                "2026-04-01T00:00:06Z"
            )]),
            &empty,
        ),
        lane_page(
            "root",
            &empty,
            &json!([{ "containerId": "ctr-root", "parentId": null, "reason": "access_revoked", "updatedAt": "2026-04-01T00:00:07Z" }]),
        ),
        lane_page(
            "root",
            &json!([ctr_item("ctr-root", None, Some(r2), "2026-04-01T00:00:08Z")]),
            &empty,
        ),
        lane_page(
            "parent:ctr-root",
            &json!([
                ctr_item("ctr-child", Some("ctr-root"), None, "2026-04-01T00:00:09Z"),
                ctr_item("ctr-new", Some("ctr-root"), None, "2026-04-01T00:00:09Z"),
            ]),
            &empty,
        ),
        lane_page(
            "parent:ctr-root",
            &empty,
            &json!([{ "containerId": "ctr-new", "parentId": "ctr-root", "reason": "access_revoked", "updatedAt": "2026-04-01T00:00:10Z" }]),
        ),
        lane_page(
            "parent:ctr-root",
            &json!([ctr_item(
                "ctr-new",
                Some("ctr-root"),
                None,
                "2026-04-01T00:00:11Z"
            )]),
            &empty,
        ),
    ]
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

#[test]
fn parent_restoration_unblocks_descendants_while_preserving_replay_and_deleted_guards() {
    let dir = TempTestDir::new("quarantine-child-restore");
    let mut db = open_chacha_db(&dir, "child-r.db", 0x62);
    let clock = FixedClock(1_765_000_000_000);
    seed_ctr(&mut db, "ctr-root", None);
    seed_ctr(&mut db, "ctr-child", Some("ctr-root"));
    seed_ctr(&mut db, "ctr-grand", Some("ctr-child"));
    let _ = record_container_tombstone(
        &mut db,
        "ctr-del",
        TombstoneReason::Deleted,
        "2026-04-01T00:00:00Z",
    )
    .unwrap();

    let mut http = ScriptedHttp::new(build_descendant_restore_script(
        &"a".repeat(64),
        &"b".repeat(64),
    ));
    let mut client = authed_client(&mut http, &clock);
    let mut crawl = |parent: Option<&str>, rev: &str, ts: &str| {
        crawl_container_parent_lane(&mut db, &mut client, parent, rev, ts).unwrap()
    };

    // Quarantine root -> child lane crawl makes zero HTTP calls while root is fenced.
    let _ = crawl(None, "rev-1", "2026-04-01T00:00:01Z");
    assert_eq!(
        crawl(Some("ctr-root"), "rev-1", "2026-04-01T00:00:01Z").pages_fetched,
        0
    );

    // Restore root via r1 -> child & grandchild inherit r1; explicit Deleted stays fenced.
    let _ = crawl(None, "rev-2", "2026-04-01T00:00:02Z");
    let out_child = crawl(Some("ctr-root"), "rev-3", "2026-04-01T00:00:03Z");
    assert_eq!(out_child.hydrated_container_ids, vec!["ctr-child"]);
    assert_eq!(out_child.fenced_container_ids, vec!["ctr-del"]);
    assert_eq!(
        crawl(Some("ctr-child"), "rev-4", "2026-04-01T00:00:04Z").hydrated_container_ids,
        vec!["ctr-grand"]
    );

    // Re-revoking ctr-child keeps it fenced under same r1; fresh r2 restores it + seeds ctr-new.
    let _ = crawl(Some("ctr-root"), "rev-5", "2026-04-01T00:00:05Z");
    assert_eq!(
        crawl(Some("ctr-root"), "rev-6", "2026-04-01T00:00:06Z").fenced_container_ids,
        vec!["ctr-child"]
    );
    let _ = crawl(None, "rev-7", "2026-04-01T00:00:07Z");
    let _ = crawl(None, "rev-8", "2026-04-01T00:00:08Z");
    assert_eq!(
        crawl(Some("ctr-root"), "rev-9", "2026-04-01T00:00:09Z").hydrated_container_ids,
        vec!["ctr-child", "ctr-new"]
    );

    // Individually revoking ctr-new must NOT clear under parent's already-consumed r2.
    let _ = crawl(Some("ctr-root"), "rev-10", "2026-04-01T00:00:10Z");
    assert_eq!(
        crawl(Some("ctr-root"), "rev-11", "2026-04-01T00:00:11Z").fenced_container_ids,
        vec!["ctr-new"]
    );
    drop(crawl);
    assert!(get_container(&mut db, "ctr-del").unwrap().is_none());
    assert!(get_container(&mut db, "ctr-new").unwrap().is_none());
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
        &json!([]),
    );
    let mut http = ScriptedHttp::new(vec![doc_page]);
    let mut client = authed_client(&mut http, &clock);
    let live_out = crawl_container_document_lane(
        &mut db,
        &mut client,
        "ctr-live",
        "notes",
        None,
        "2026-04-01T00:00:03Z",
    )
    .unwrap();
    assert_eq!(live_out.discovered_document_ids, vec!["doc-alive"]);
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
