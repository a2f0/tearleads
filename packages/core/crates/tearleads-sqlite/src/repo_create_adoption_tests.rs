//! SQLite repository tests for `container.create` adoption cycle-breaking,
//! startup wakeup of non-foreign hydrated creates, and parent-hydration wakeup.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::intent_ops::{
    AdoptionPlacementInput, SettleContainerCreateInput, get_local_intent,
    new_container_move_intent, settle_container_create_intent_cas,
    wake_hydrated_container_creates_in_tx, wake_hydrated_parked_container_creates_on_startup,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_sync_notices, upsert_local_intent,
};

use crate::repo_containers_tests::{open_migrated_db, sample_container};

fn seed_create(
    db: &mut crate::NativeSqliteConnection,
    id: &str,
    parent: &str,
    sync_status: LocalIntentSyncStatus,
    failure_code: Option<&str>,
    now: &str,
) {
    upsert_local_intent(
        db,
        &LocalIntentRecord {
            id: format!("i-{id}"),
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            subject_id: id.to_owned(),
            local_id: None,
            target_container_id: parent.to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status,
            hold: LocalIntentHold::None,
            failure_code: failure_code.map(str::to_owned),
            last_error: failure_code.map(|_| "err".to_owned()),
            last_attempted_at: None,
            created_at: now.to_owned(),
            updated_at: now.to_owned(),
        },
    )
    .unwrap();
}

#[test]
fn adopted_create_settlement_breaks_conflicting_local_move_cycle_and_records_notice() {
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
    seed_create(
        &mut conn,
        "folder-f",
        "root-1",
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );

    let settled = settle_container_create_intent_cas(
        &mut conn,
        &SettleContainerCreateInput {
            container_id: "folder-f",
            expected_id: "i-folder-f",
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
    assert!(
        get_local_intent(&mut conn, LocalIntentLane::ContainerMove, "archive")
            .unwrap()
            .is_none(),
        "conflicting move intent must be abandoned cleanly"
    );
    let notices = list_local_sync_notices(&mut conn).unwrap();
    assert!(notices.iter().any(|n| {
        n.kind == "container_move_reverted"
            && n.object_id == "archive"
            && n.refusal_code == "container_cycle"
    }));
}

#[test]
fn startup_and_parent_hydration_wake_non_foreign_creates() {
    let mut db = open_migrated_db();
    let now = "2026-04-07T00:06:00.000Z";
    for (id, parent) in [
        ("root-1", None),
        ("hyd-parked", Some("root-1")),
        ("hyd-foreign", Some("root-1")),
        ("orphan-child", Some("missing-parent")),
    ] {
        let mut ctr = sample_container(id, parent, "admin", parent.is_none());
        ctr.server_created_at = Some(now.to_owned());
        upsert_container(&mut db, &ctr).unwrap();
    }
    seed_create(
        &mut db,
        "hyd-parked",
        "root-1",
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    seed_create(
        &mut db,
        "hyd-foreign",
        "root-1",
        LocalIntentSyncStatus::Blocked,
        Some("foreign_container_create"),
        now,
    );
    seed_create(
        &mut db,
        "orphan-child",
        "missing-parent",
        LocalIntentSyncStatus::Unavailable,
        Some("missing_local_container"),
        now,
    );

    assert_eq!(
        wake_hydrated_parked_container_creates_on_startup(&mut db, now).unwrap(),
        2
    );
    assert_eq!(
        get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "hyd-parked")
            .unwrap()
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Pending
    );
    assert_eq!(
        get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "hyd-foreign")
            .unwrap()
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Blocked
    );

    seed_create(
        &mut db,
        "orphan-child",
        "missing-parent",
        LocalIntentSyncStatus::Unavailable,
        Some("missing_local_container"),
        now,
    );
    assert!(
        wake_hydrated_container_creates_in_tx(&mut db, &["missing-parent".to_owned()], now)
            .unwrap()
    );
    assert_eq!(
        get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "orphan-child")
            .unwrap()
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Pending
    );
}

#[test]
fn adopted_create_rejects_unbreakable_cycle_and_rolls_back_savepoint() {
    let mut db = open_migrated_db();
    let now = "2026-04-07T00:06:00.000Z";
    upsert_container(&mut db, &sample_container("root-1", None, "admin", true)).unwrap();
    upsert_container(
        &mut db,
        &sample_container("hyd-parked", Some("root-1"), "admin", false),
    )
    .unwrap();
    upsert_container(
        &mut db,
        &sample_container("stuck-child", Some("hyd-parked"), "admin", false),
    )
    .unwrap();
    seed_create(
        &mut db,
        "hyd-parked",
        "root-1",
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    let err = settle_container_create_intent_cas(
        &mut db,
        &SettleContainerCreateInput {
            container_id: "hyd-parked",
            expected_id: "i-hyd-parked",
            expected_updated_at: now,
            remote_container_id: "hyd-parked",
            remote_metadata_document_id: "m",
            remote_metadata_access_state_hash: "h",
            server_timestamp: now,
            now_iso: now,
            adoption_placement: Some(AdoptionPlacementInput {
                birth_parent_id: "root-1",
                remote_parent_id: "stuck-child",
                desired_parent_id: "root-1",
                owed_move_intent_id: None,
            }),
        },
    )
    .unwrap_err();
    assert!(matches!(err, RepoError::InvalidInput(_)));
    assert_eq!(
        get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "hyd-parked")
            .unwrap()
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Pending
    );
}
