#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, get_container, get_container_tombstone, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status, upsert_local_intent,
};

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
    let doc_item = |id: &str, links: &[&str]| {
        json!({
            "id": id, "currentAccessEpoch": 1, "currentAccessStateHash": "1".repeat(64),
            "effectiveAccessLevel": "read", "linkedContainerIds": links, "updateCount": 1,
            "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:00Z",
        })
    };
    let page = |items: serde_json::Value| {
        json_resp(
            200,
            &json!({ "results": [{ "laneId": "docs:ctr-1", "page": {
                "items": items, "tombstones": [], "hasMore": false, "nextWatermark": null,
            } }] }),
        )
    };
    let mut http = ScriptedHttp::new(vec![
        page(json!([doc_item("doc-unlinked", &["ctr-other"])])),
        page(json!([
            doc_item("loc-clash", &["ctr-1"]),
            doc_item("doc-sibling-ok", &["ctr-1"]),
        ])),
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
    let clash_out = crawl_container_document_lane(
        &mut db,
        &mut client,
        "ctr-1",
        "notes",
        None,
        "2026-04-01T00:00:01Z",
    )
    .unwrap();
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
            // Root-lane shared-subfolder & same-page parent guards live in `executor_tests.rs`.
            "laneId": "parent:parent-a",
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
    let omitted_doc_resp = json!({
        "results": [{ "documentId": "doc-asked", "deferred": true }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &bad_parent_tomb),
        json_resp(200, &bad_doc_tomb),
        json_resp(200, &unrequested_deferred),
        json_resp(200, &unrequested_fail),
        json_resp(200, &omitted_doc_resp),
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
    let frontier2 = DocumentPullFrontier {
        document_id: "doc-asked-2".to_owned(),
        ..frontier.clone()
    };
    assert!(matches!(
        query_document_pulls(&mut client, std::slice::from_ref(&frontier)),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_document_pulls(&mut client, std::slice::from_ref(&frontier)),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_document_pulls(&mut client, &[frontier, frontier2]),
        Err(SyncError::Protocol(_))
    ));
}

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

fn seed_pending_move_intent(db: &mut impl StoragePort, container_id: &str) {
    upsert_local_intent(
        db,
        &LocalIntentRecord {
            id: format!("intent-move-{container_id}"),
            lane: LocalIntentLane::ContainerMove,
            intent_type: "container.move".to_owned(),
            subject_id: container_id.to_owned(),
            local_id: None,
            target_container_id: "ctr-dest".to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Pending,
            hold: LocalIntentHold::None,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
}

#[test]
fn unsigned_tombstone_quarantines_descendants_preserves_intents_and_marks_restore_nothing() {
    let dir = TempTestDir::new("quarantine-and-replay");
    let mut db = open_chacha_db(&dir, "qr.db", 0x60);
    let clock = FixedClock(1_765_000_000_000);
    seed_ctr(&mut db, "ctr-root", None);
    seed_ctr(&mut db, "ctr-child", Some("ctr-root"));
    seed_pending_move_intent(&mut db, "ctr-root");

    let r1 = "a".repeat(64);
    let r2 = "b".repeat(64);
    let revoke_page = |ts: &str| {
        json!({
            "results": [{
                "laneId": "root",
                "page": {
                    "items": [],
                    "tombstones": [{
                        "containerId": "ctr-root", "parentId": null,
                        "reason": "deleted", "updatedAt": ts,
                    }],
                    "hasMore": false, "nextWatermark": null,
                },
            }],
        })
    };
    let restore_page = |rid: &str, ts: &str| {
        json!({
            "results": [{
                "laneId": "root",
                "page": {
                    "items": [{
                        "id": "ctr-root", "organizationId": "org-1", "parentId": null,
                        "systemSlot": null, "metadataDocumentId": "meta-ctr-root",
                        "effectiveAccessLevel": "admin", "restorationId": rid,
                        "createdAt": "2026-04-01T00:00:00Z", "updatedAt": ts,
                    }],
                    "tombstones": [], "hasMore": false, "nextWatermark": null,
                },
            }],
        })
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
    assert_eq!(
        get_container_tombstone(&mut db, "ctr-root")
            .unwrap()
            .unwrap()
            .reason,
        TombstoneReason::AccessRevoked
    );
    assert_eq!(
        get_container_tombstone(&mut db, "ctr-child")
            .unwrap()
            .unwrap()
            .reason,
        TombstoneReason::AccessRevoked
    );
    assert_eq!(
        list_local_intents_by_lane_status(
            &mut db,
            LocalIntentLane::ContainerMove,
            LocalIntentSyncStatus::Pending,
        )
        .unwrap()
        .len(),
        1,
        "LocalWorkSurvives: unsigned quarantine MUST retain local_intents"
    );

    // 2. A fresh restorationId r1 restores nothing.
    let out_r1 =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-2", "2026-04-01T00:00:02Z")
            .unwrap();
    assert_eq!(out_r1.fenced_container_ids, vec!["ctr-root"]);
    assert!(get_container(&mut db, "ctr-root").unwrap().is_none());

    // 3. Second revocation + replayed r1 MUST STAY FENCED!
    let _ =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-3", "2026-04-01T00:00:03Z")
            .unwrap();
    let out_replay =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-4", "2026-04-01T00:00:04Z")
            .unwrap();
    assert_eq!(out_replay.fenced_container_ids, vec!["ctr-root"]);
    assert!(get_container(&mut db, "ctr-root").unwrap().is_none());

    // 4. Neither does a fresh restorationId r2, and the unsent move is still there.
    let out_r2 =
        crawl_container_parent_lane(&mut db, &mut client, None, "rev-5", "2026-04-01T00:00:05Z")
            .unwrap();
    assert_eq!(out_r2.fenced_container_ids, vec!["ctr-root"]);
    assert!(get_container(&mut db, "ctr-root").unwrap().is_none());
    let (lane, pending) = (
        LocalIntentLane::ContainerMove,
        LocalIntentSyncStatus::Pending,
    );
    let unsent = list_local_intents_by_lane_status(&mut db, lane, pending).unwrap();
    assert_eq!(unsent.len(), 1);
}
