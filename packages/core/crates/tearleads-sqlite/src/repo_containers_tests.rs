#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, VerifiedSessionRoot, clear_container_tombstone_if_generation,
    delete_containers_cascade, get_container, is_container_binding_superseded,
    list_child_containers, list_root_lane_containers, record_container_tombstone,
    record_superseded_container_binding, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    LocalSyncNoticeRecord, MAX_LOCAL_SYNC_NOTICES, list_local_intents_by_lane_status,
    list_local_sync_notices, record_local_sync_notice, settle_local_intent_cas,
    upsert_local_intent,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    forget_unheld_document_lanes, get_container_sync_watermark, list_owed_document_lane_containers,
    request_document_lane_revalidations, save_container_sync_watermark,
    settle_document_lane_revalidation,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

pub(crate) fn open_migrated_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

pub(crate) fn sample_container(
    id: &str,
    parent_id: Option<&str>,
    level: &str,
    root_lane_member: bool,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: parent_id.map(str::to_owned),
        metadata_document_id: Some(format!("meta-{id}")),
        system_slot: None,
        display_name: Some(id.to_owned()),
        icon: None,
        effective_access_level: level.to_owned(),
        root_lane_member,
        local_created_at: "2026-01-01".to_owned(),
        local_updated_at: "2026-01-01".to_owned(),
        server_created_at: None,
        server_updated_at: None,
    }
}

fn seed_root_and_child_containers(conn: &mut NativeSqliteConnection) {
    let mut root = sample_container("root-1", None, "admin", true);
    root.metadata_document_id = Some("md-1".to_owned());
    root.display_name = Some("Root".to_owned());
    let mut child = sample_container("child-1", Some("root-1"), "admin", false);
    child.metadata_document_id = Some("md-1".to_owned());
    child.display_name = Some("Folder".to_owned());
    upsert_container(conn, &root).unwrap();
    upsert_container(conn, &child).unwrap();
}

#[test]
fn containers_tombstones_roots_and_superseded_bindings_enforce_guards() {
    let mut conn = open_migrated_db();
    seed_root_and_child_containers(&mut conn);
    // Cross-organization container reassignment must be refused.
    let wrong_org = ContainerRecord {
        id: "child-1".to_owned(),
        organization_id: "org-evil".to_owned(),
        parent_id: Some("root-1".to_owned()),
        metadata_document_id: None,
        system_slot: None,
        display_name: Some("Hijacked".to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        local_created_at: "2026-01-01".to_owned(),
        local_updated_at: "2026-01-02".to_owned(),
        server_created_at: None,
        server_updated_at: None,
    };
    assert!(matches!(
        upsert_container(&mut conn, &wrong_org),
        Err(RepoError::OwnershipMismatch { .. })
    ));
    assert_eq!(list_child_containers(&mut conn, "root-1").unwrap().len(), 1);
    assert_eq!(
        list_root_lane_containers(&mut conn, "org-1").unwrap().len(),
        1
    );

    upsert_verified_session_root(
        &mut conn,
        &VerifiedSessionRoot {
            organization_id: "org-1".to_owned(),
            container_id: "root-1".to_owned(),
            create_signer_user_id: "alice".to_owned(),
            root_container_id: "root-1".to_owned(),
            root_create_signer_user_id: "alice".to_owned(),
            parent_id: None,
            system_slot: None,
        },
    )
    .unwrap();
    record_superseded_container_binding(&mut conn, "child-1", "org-old", "2026-01-02").unwrap();
    assert!(is_container_binding_superseded(&mut conn, "child-1", "org-old").unwrap());

    let t1 =
        record_container_tombstone(&mut conn, "child-1", TombstoneReason::Deleted, "2026-01-03")
            .unwrap();
    assert_eq!(t1.generation, 1);
    let t2 = record_container_tombstone(
        &mut conn,
        "child-1",
        TombstoneReason::AccessRevoked,
        "2026-01-02",
    )
    .unwrap();
    assert_eq!(t2.generation, 2);
    assert_eq!(t2.reason, TombstoneReason::Deleted);
    assert_eq!(t2.updated_at, "2026-01-03");
    assert!(!clear_container_tombstone_if_generation(&mut conn, "child-1", 1).unwrap());
    assert!(clear_container_tombstone_if_generation(&mut conn, "child-1", 2).unwrap());
}

#[test]
fn watermarks_and_lane_revalidations_work() {
    let mut conn = open_migrated_db();
    seed_root_and_child_containers(&mut conn);

    let lane = ContainerSyncLane::Documents("child-1".to_owned());
    assert!(
        save_container_sync_watermark(
            &mut conn,
            &lane,
            &ContainerSyncWatermark {
                watermark_updated_at: "2026-01-05".to_owned(),
                watermark_id: "doc-9".to_owned(),
                updated_at: "2026-01-05".to_owned(),
            },
            Some("2026-01-05"),
        )
        .unwrap()
    );
    assert_eq!(
        get_container_sync_watermark(&mut conn, &lane)
            .unwrap()
            .unwrap()
            .watermark_id,
        "doc-9"
    );

    // Document-lane save for a container not stored locally must be a no-op.
    let unheld_lane = ContainerSyncLane::Documents("missing-ctr".to_owned());
    assert!(
        !save_container_sync_watermark(
            &mut conn,
            &unheld_lane,
            &ContainerSyncWatermark {
                watermark_updated_at: "2026-01-05".to_owned(),
                watermark_id: "doc-x".to_owned(),
                updated_at: "2026-01-05".to_owned(),
            },
            Some("2026-01-05"),
        )
        .unwrap()
    );
    assert!(
        get_container_sync_watermark(&mut conn, &unheld_lane)
            .unwrap()
            .is_none()
    );

    // Legacy cursor_format=1 with '/' must read back as None (forcing replay).
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "container_sync_watermarks"
                (lane_kind, lane_id, watermark_updated_at, watermark_id, cursor_format, updated_at)
                VALUES ('container_parent', 'root', '2026-01-01', 'a/b', 1, '2026-01-01')"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    assert!(
        get_container_sync_watermark(&mut conn, &ContainerSyncLane::Parent(None))
            .unwrap()
            .is_none()
    );

    request_document_lane_revalidations(
        &mut conn,
        &[
            DocumentLaneRevalidation {
                container_id: "child-1".to_owned(),
                revision: "r1".to_owned(),
                requested_at: "2026-01-05".to_owned(),
            },
            DocumentLaneRevalidation {
                container_id: "unheld-99".to_owned(),
                revision: "r2".to_owned(),
                requested_at: "2026-01-05".to_owned(),
            },
        ],
    )
    .unwrap();
    forget_unheld_document_lanes(&mut conn).unwrap();
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap(),
        vec!["child-1"]
    );
    assert!(!settle_document_lane_revalidation(&mut conn, "child-1", "wrong-rev").unwrap());
    assert!(settle_document_lane_revalidation(&mut conn, "child-1", "r1").unwrap());
}

fn sample_pending_intent(id: &str, lane: LocalIntentLane, subject: &str) -> LocalIntentRecord {
    LocalIntentRecord {
        id: id.to_owned(),
        lane,
        intent_type: lane.as_str().to_owned(),
        subject_id: subject.to_owned(),
        local_id: None,
        target_container_id: "root-1".to_owned(),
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
        created_at: "2026-01-06".to_owned(),
        updated_at: "2026-01-06".to_owned(),
    }
}

#[test]
fn delete_containers_cascade_clears_container_tables_and_intents() {
    let mut conn = open_migrated_db();
    seed_root_and_child_containers(&mut conn);

    let docs_lane = ContainerSyncLane::Documents("child-1".to_owned());
    let parent_lane = ContainerSyncLane::Parent(Some("child-1".to_owned()));
    let wm = |id: &str, ts: &str| ContainerSyncWatermark {
        watermark_updated_at: ts.to_owned(),
        watermark_id: id.to_owned(),
        updated_at: ts.to_owned(),
    };
    save_container_sync_watermark(
        &mut conn,
        &docs_lane,
        &wm("doc-9", "2026-01-05"),
        Some("2026-01-05"),
    )
    .unwrap();
    save_container_sync_watermark(&mut conn, &parent_lane, &wm("sub-1", "2026-01-06"), None)
        .unwrap();
    request_document_lane_revalidations(
        &mut conn,
        &[DocumentLaneRevalidation {
            container_id: "child-1".to_owned(),
            revision: "r3".to_owned(),
            requested_at: "2026-01-06".to_owned(),
        }],
    )
    .unwrap();
    tearleads_client::repos::documents::replace_document_container_links(
        &mut conn,
        "doc-linked",
        &["child-1"],
        "2026-01-06",
    )
    .unwrap();
    upsert_local_intent(
        &mut conn,
        &sample_pending_intent("i-mv", LocalIntentLane::ContainerMove, "child-1"),
    )
    .unwrap();
    upsert_local_intent(
        &mut conn,
        &sample_pending_intent("i-cr", LocalIntentLane::ContainerCreate, "child-1"),
    )
    .unwrap();
    upsert_local_intent(
        &mut conn,
        &sample_pending_intent("i-keep", LocalIntentLane::ContainerMove, "root-1"),
    )
    .unwrap();

    delete_containers_cascade(&mut conn, &["child-1"]).unwrap();
    assert!(get_container(&mut conn, "child-1").unwrap().is_none());
    assert!(
        !save_container_sync_watermark(
            &mut conn,
            &docs_lane,
            &wm("late-doc", "2026-01-07"),
            Some("2026-01-07")
        )
        .unwrap()
    );
    assert!(
        get_container_sync_watermark(&mut conn, &docs_lane)
            .unwrap()
            .is_none()
    );
    assert!(
        get_container_sync_watermark(&mut conn, &parent_lane)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap().len(),
        0
    );
    assert_eq!(
        list_local_intents_by_lane_status(
            &mut conn,
            LocalIntentLane::ContainerCreate,
            LocalIntentSyncStatus::Pending,
        )
        .unwrap()
        .len(),
        0
    );
    let kept_moves = list_local_intents_by_lane_status(
        &mut conn,
        LocalIntentLane::ContainerMove,
        LocalIntentSyncStatus::Pending,
    )
    .unwrap();
    assert_eq!(kept_moves.len(), 1);
    assert_eq!(kept_moves[0].subject_id, "root-1");
    let remaining_links = conn
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "document_container_projection" WHERE container_id = 'child-1'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(remaining_links.rows.len(), 0);
}

#[test]
fn local_intents_coalesce_with_cas_and_notices_prune_overflow() {
    let mut conn = open_migrated_db();

    let intent = LocalIntentRecord {
        id: "rev-1".to_owned(),
        lane: LocalIntentLane::ContainerMove,
        intent_type: "container.move".to_owned(),
        subject_id: "root-1".to_owned(),
        local_id: None,
        target_container_id: "dest-1".to_owned(),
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
        created_at: "2026-01-01".to_owned(),
        updated_at: "2026-01-01".to_owned(),
    };
    upsert_local_intent(&mut conn, &intent).unwrap();
    let coalesced = LocalIntentRecord {
        id: "rev-2".to_owned(),
        target_container_id: "dest-2".to_owned(),
        updated_at: "2026-01-02".to_owned(),
        ..intent
    };
    upsert_local_intent(&mut conn, &coalesced).unwrap();
    let pending = list_local_intents_by_lane_status(
        &mut conn,
        LocalIntentLane::ContainerMove,
        LocalIntentSyncStatus::Pending,
    )
    .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].target_container_id, "dest-2");
    assert!(!settle_local_intent_cas(&mut conn, "rev-1", "2026-01-01").unwrap());
    assert!(settle_local_intent_cas(&mut conn, "rev-2", "2026-01-02").unwrap());

    for i in 0..205_u32 {
        record_local_sync_notice(
            &mut conn,
            &LocalSyncNoticeRecord {
                id: format!("n-{i:04}"),
                kind: "container_move_reverted".to_owned(),
                organization_id: Some("org-1".to_owned()),
                object_id: "c-1".to_owned(),
                refusal_code: "forbidden".to_owned(),
                message: "reverted".to_owned(),
                created_at: format!("2026-01-01T00:00:{i:03}Z"),
            },
        )
        .unwrap();
    }
    assert_eq!(
        list_local_sync_notices(&mut conn).unwrap().len(),
        MAX_LOCAL_SYNC_NOTICES
    );
}

#[test]
fn adopted_create_settlement_breaks_conflicting_local_move_cycle() {
    use tearleads_client::repos::intent_ops::{
        AdoptionPlacementInput, SettleContainerCreateInput, get_local_intent,
        new_container_move_intent, settle_container_create_intent_cas,
    };

    let mut conn = open_migrated_db();
    let now = "2026-04-07T00:05:00.000Z";
    upsert_container(&mut conn, &sample_container("root-1", None, "admin", true)).unwrap();
    let mut pending_f = sample_container("folder-f", Some("root-1"), "admin", false);
    pending_f.metadata_document_id = None;
    pending_f.server_created_at = None;
    upsert_container(&mut conn, &pending_f).unwrap();
    // Local move Archive -> pending F collides with peer move F -> Archive.
    upsert_container(
        &mut conn,
        &sample_container("archive", Some("folder-f"), "admin", false),
    )
    .unwrap();
    let mv = new_container_move_intent(
        "mv-archive".to_owned(),
        "archive",
        "folder-f",
        "root-1".to_owned(),
        false,
        now.to_owned(),
        now,
    );
    upsert_local_intent(&mut conn, &mv).unwrap();
    upsert_local_intent(
        &mut conn,
        &LocalIntentRecord {
            id: "create-f".to_owned(),
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            subject_id: "folder-f".to_owned(),
            target_container_id: "root-1".to_owned(),
            source_container_id: None,
            ..mv
        },
    )
    .unwrap();

    let settled = settle_container_create_intent_cas(
        &mut conn,
        &SettleContainerCreateInput {
            container_id: "folder-f",
            expected_id: "create-f",
            expected_updated_at: now,
            remote_container_id: "folder-f",
            remote_metadata_document_id: "meta-f",
            remote_metadata_access_state_hash: "hash-f",
            server_timestamp: now,
            now_iso: now,
            adoption_placement: Some(AdoptionPlacementInput {
                birth_parent_id: "root-1",
                remote_parent_id: "archive",
                desired_parent_id: "root-1",
                owed_move_intent_id: None,
            }),
        },
    )
    .unwrap();
    assert!(settled);
    assert_eq!(
        get_container(&mut conn, "folder-f")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("archive")
    );
    assert_eq!(
        get_container(&mut conn, "archive")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("root-1")
    );
    let parked_mv = get_local_intent(&mut conn, LocalIntentLane::ContainerMove, "archive")
        .unwrap()
        .unwrap();
    assert_eq!(parked_mv.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(parked_mv.failure_code.as_deref(), Some("container_cycle"));
}
