#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};

use crate::sync::SyncError;
use crate::sync::containers::{
    ContainerDocumentLaneRequest, ContainerParentLaneRequest, crawl_container_document_lane,
    crawl_container_parent_lane, query_container_document_lanes, query_container_parent_lanes,
};
use crate::sync::document_pull::query_document_pulls;
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

#[test]
fn container_lane_wire_refuses_ids_only_and_heads_only_shape_mismatches() {
    let clock = FixedClock(1_765_000_000_000);
    let bad_ids_only = json!({
        "results": [{
            "laneId": "root",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    });
    let bad_heads_only = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &bad_ids_only),
        json_resp(200, &bad_heads_only),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        query_container_parent_lanes(
            &mut client,
            &[ContainerParentLaneRequest {
                lane_id: "root".to_owned(),
                parent_id: None,
                watermark: None,
                limit: Some(10),
                ids_only: true,
            }],
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_container_document_lanes(
            &mut client,
            &[ContainerDocumentLaneRequest {
                lane_id: "docs:ctr-1".to_owned(),
                container_id: "ctr-1".to_owned(),
                watermark: None,
                limit: Some(10),
                heads_only: true,
            }],
            None,
        ),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn document_lane_refuses_unlinked_container_and_local_id_collision() {
    let dir = TempTestDir::new("lane-shape-guards");
    let mut db = open_chacha_db(&dir, "lane-g.db", 0x5c);
    let clock = FixedClock(1_765_000_000_000);
    let unlinked_doc = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-unlinked", "currentAccessEpoch": 1,
                    "currentAccessStateHash": "1".repeat(64), "effectiveAccessLevel": "read",
                    "linkedContainerIds": ["ctr-other"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let colliding_doc = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "loc-clash", "currentAccessEpoch": 1,
                    "currentAccessStateHash": "1".repeat(64), "effectiveAccessLevel": "read",
                    "linkedContainerIds": ["ctr-1"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &unlinked_doc),
        json_resp(200, &colliding_doc),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        crawl_container_document_lane(
            &mut db,
            &mut client,
            "ctr-1",
            "notes",
            None,
            "2026-04-01T00:00:00Z"
        ),
        Err(SyncError::Protocol(_))
    ));

    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: "loc-clash".to_owned(),
            document_id: Some("doc-different".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    assert!(matches!(
        crawl_container_document_lane(
            &mut db,
            &mut client,
            "ctr-1",
            "notes",
            None,
            "2026-04-01T00:00:01Z"
        ),
        Err(SyncError::Repo(RepoError::InvalidInput(_)))
    ));
}

#[test]
fn document_lane_preserves_container_links_on_stale_access_epoch() {
    let dir = TempTestDir::new("lane-stale-links");
    let mut db = open_chacha_db(&dir, "lane-sl.db", 0x5f);
    let clock = FixedClock(1_765_000_000_000);
    let fresh_links_doc = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-ep-links", "currentAccessEpoch": 5,
                    "currentAccessStateHash": "5".repeat(64), "effectiveAccessLevel": "admin",
                    "linkedContainerIds": ["ctr-1", "ctr-2"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:01Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let stale_links_doc = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-ep-links", "currentAccessEpoch": 2,
                    "currentAccessStateHash": "2".repeat(64), "effectiveAccessLevel": "read",
                    "linkedContainerIds": ["ctr-1"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:02Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fresh_links_doc),
        json_resp(200, &stale_links_doc),
    ]);
    let mut client = authed_client(&mut http, &clock);

    // Epoch 5 links to ["ctr-1", "ctr-2"]; stale epoch 2 MUST NOT drop "ctr-2"!
    let _ = crawl_container_document_lane(
        &mut db,
        &mut client,
        "ctr-1",
        "notes",
        None,
        "2026-04-01T00:00:02Z",
    )
    .unwrap();
    let _ = crawl_container_document_lane(
        &mut db,
        &mut client,
        "ctr-1",
        "notes",
        None,
        "2026-04-01T00:00:03Z",
    )
    .unwrap();
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "document_container_projection"
                    WHERE document_id = 'doc-ep-links' ORDER BY container_id ASC"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let links: Vec<String> = res
        .rows
        .iter()
        .filter_map(|r| match r.columns.get("container_id") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(links, vec!["ctr-1".to_owned(), "ctr-2".to_owned()]);
}

#[test]
fn lane_tombstones_and_pull_batch_refuse_cross_lane_and_unrequested_ids() {
    let dir = TempTestDir::new("cross-lane-tomb");
    let mut db = open_chacha_db(&dir, "clt.db", 0x5e);
    let clock = FixedClock(1_765_000_000_000);
    let bad_parent_tomb = json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [],
                "tombstones": [{
                    "containerId": "ctr-child", "parentId": "ctr-other-parent",
                    "reason": "deleted", "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let bad_doc_tomb = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [],
                "tombstones": [{
                    "containerId": "ctr-victim", "documentId": "doc-x",
                    "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let unrequested_deferred = json!({
        "results": [{ "documentId": "doc-unrequested", "deferred": true }],
    });
    let unrequested_fail = json!({
        "results": [{
            "documentId": "doc-unrequested",
            "failure": { "status": 404, "code": "document_not_found", "error": "nope" },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &bad_parent_tomb),
        json_resp(200, &bad_doc_tomb),
        json_resp(200, &unrequested_deferred),
        json_resp(200, &unrequested_fail),
    ]);
    let mut client = authed_client(&mut http, &clock);
    assert!(matches!(
        crawl_container_parent_lane(&mut db, &mut client, None, "r1", "2026-04-01T00:00:00Z"),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        crawl_container_document_lane(
            &mut db,
            &mut client,
            "ctr-1",
            "notes",
            None,
            "2026-04-01T00:00:00Z",
        ),
        Err(SyncError::Protocol(_))
    ));
    let frontier = DocumentPullFrontier {
        document_id: "doc-asked".to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "3".repeat(64),
        expected_target_hash: "5".repeat(64),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    assert!(matches!(
        query_document_pulls(&mut client, std::slice::from_ref(&frontier)),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_document_pulls(&mut client, &[frontier]),
        Err(SyncError::Protocol(_))
    ));
}
