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
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, RESTORED_CREATE_TYPE,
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
    let base = new_container_move_intent(
        format!("i-{id}"),
        id,
        parent,
        String::new(),
        false,
        now.to_owned(),
        now,
    );
    upsert_local_intent(
        db,
        &LocalIntentRecord {
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            source_container_id: None,
            sync_status,
            failure_code: failure_code.map(str::to_owned),
            last_error: failure_code.map(|_| "err".to_owned()),
            ..base
        },
    )
    .unwrap();
}

fn create_status(db: &mut crate::NativeSqliteConnection, id: &str) -> LocalIntentSyncStatus {
    get_local_intent(db, LocalIntentLane::ContainerCreate, id)
        .unwrap()
        .unwrap()
        .sync_status
}

fn settle_adopted(
    conn: &mut crate::NativeSqliteConnection,
    cid: &str,
    remote_parent: &str,
    now: &str,
) -> Result<bool, RepoError> {
    settle_container_create_intent_cas(
        conn,
        &SettleContainerCreateInput {
            container_id: cid,
            expected_id: &format!("i-{cid}"),
            expected_updated_at: now,
            remote_container_id: cid,
            remote_metadata_document_id: "meta-f",
            remote_metadata_access_state_hash: "hash-f",
            server_timestamp: now,
            now_iso: now,
            adoption_placement: Some(AdoptionPlacementInput {
                birth_parent_id: "root-1",
                remote_parent_id: remote_parent,
                desired_parent_id: "root-1",
                owed_move_intent_id: None,
            }),
        },
    )
}

fn assert_cycle_broken_for_archive(conn: &mut crate::NativeSqliteConnection) {
    assert_eq!(
        get_container(conn, "folder-f")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("archive")
    );
    assert_eq!(
        get_container(conn, "archive")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("root-1")
    );
    assert!(list_local_sync_notices(conn).unwrap().iter().any(|n| {
        n.kind == "container_move_reverted"
            && n.object_id == "archive"
            && n.refusal_code == "container_cycle"
    }));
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

    assert!(settle_adopted(&mut conn, "folder-f", "archive", now).unwrap());
    assert_cycle_broken_for_archive(&mut conn);
    assert!(
        get_local_intent(&mut conn, LocalIntentLane::ContainerMove, "archive")
            .unwrap()
            .is_none()
    );
}

/// A backup can call any folder new. If the server has it already, it stays there.
#[test]
fn an_adopted_create_out_of_a_backup_moves_nothing() {
    let now = "2026-04-07T00:05:00.000Z";
    for (intent_type, shown_in, is_moved) in [
        ("container.create", "shared", true),
        (RESTORED_CREATE_TYPE, "root-1", false),
    ] {
        let mut conn = open_migrated_db();
        for (id, parent) in [
            ("root-1", None),
            ("shared", Some("root-1")),
            ("private", Some("shared")),
        ] {
            upsert_container(&mut conn, &sample_container(id, parent, "admin", false)).unwrap();
        }
        let pending = LocalIntentSyncStatus::Pending;
        seed_create(&mut conn, "private", "shared", pending, None, now);
        let lane = LocalIntentLane::ContainerCreate;
        let mut create = get_local_intent(&mut conn, lane, "private")
            .unwrap()
            .unwrap();
        intent_type.clone_into(&mut create.intent_type);
        upsert_local_intent(&mut conn, &create).unwrap();
        let settled = settle_container_create_intent_cas(
            &mut conn,
            &SettleContainerCreateInput {
                container_id: "private",
                expected_id: "i-private",
                expected_updated_at: now,
                remote_container_id: "private",
                remote_metadata_document_id: "meta-private",
                remote_metadata_access_state_hash: "hash-private",
                server_timestamp: now,
                now_iso: now,
                adoption_placement: Some(AdoptionPlacementInput {
                    birth_parent_id: "root-1",
                    remote_parent_id: "root-1",
                    desired_parent_id: "shared",
                    owed_move_intent_id: Some("owed"),
                }),
            },
        );
        assert!(settled.unwrap(), "{intent_type}");
        let moved = get_local_intent(&mut conn, LocalIntentLane::ContainerMove, "private");
        assert_eq!(moved.unwrap().is_some(), is_moved, "{intent_type}");
        let folder = get_container(&mut conn, "private").unwrap().unwrap();
        assert_eq!(folder.parent_id.as_deref(), Some(shown_in), "{intent_type}");
    }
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
        create_status(&mut db, "hyd-parked"),
        LocalIntentSyncStatus::Pending
    );
    assert_eq!(
        create_status(&mut db, "hyd-foreign"),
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
        create_status(&mut db, "orphan-child"),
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
    let err = settle_adopted(&mut db, "hyd-parked", "stuck-child", now).unwrap_err();
    assert!(matches!(err, RepoError::InvalidInput(_)));
    assert_eq!(
        create_status(&mut db, "hyd-parked"),
        LocalIntentSyncStatus::Pending
    );
}

#[test]
fn adopted_create_settlement_breaks_retargeted_create_intent_cycle() {
    let mut conn = open_migrated_db();
    let now = "2026-04-07T00:07:00.000Z";
    upsert_container(&mut conn, &sample_container("root-1", None, "admin", true)).unwrap();
    for (id, parent) in [("folder-f", "root-1"), ("archive", "folder-f")] {
        let mut ctr = sample_container(id, Some(parent), "admin", false);
        ctr.metadata_document_id = None;
        ctr.server_created_at = None;
        upsert_container(&mut conn, &ctr).unwrap();
    }
    seed_create(
        &mut conn,
        "folder-f",
        "root-1",
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    let mut archive_create =
        get_local_intent(&mut conn, LocalIntentLane::ContainerCreate, "folder-f")
            .unwrap()
            .unwrap();
    archive_create.id = "i-archive".to_owned();
    archive_create.subject_id = "archive".to_owned();
    archive_create.target_container_id = "folder-f".to_owned();
    archive_create.source_container_id = Some("root-1".to_owned());
    upsert_local_intent(&mut conn, &archive_create).unwrap();

    assert!(settle_adopted(&mut conn, "folder-f", "archive", now).unwrap());
    assert_cycle_broken_for_archive(&mut conn);
    let retargeted = get_local_intent(&mut conn, LocalIntentLane::ContainerCreate, "archive")
        .unwrap()
        .unwrap();
    assert_eq!(retargeted.target_container_id, "root-1");
    assert_eq!(retargeted.source_container_id, None);
}

#[test]
fn wake_two_factor_denied_skips_placement_reconciled_and_preserves_targets() {
    use tearleads_client::repos::document_runtime::{
        IntentLinkOperation, list_intent_link_targets, replace_intent_link_targets,
    };
    use tearleads_client::repos::intent_ops::wake_two_factor_denied_intents;
    use tearleads_client::repos::intents::{
        LocalIntentHold, LocalIntentRecord, PLACEMENT_RECONCILED_HOLD_KIND, upsert_local_intent,
    };

    let mut conn = open_migrated_db();
    let now = "2026-04-07T00:08:00.000Z";
    let mk = |id: &str, doc: &str, replace: bool, hold: LocalIntentHold| LocalIntentRecord {
        id: id.to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        subject_id: doc.to_owned(),
        intent_type: "document.move".to_owned(),
        local_id: Some(format!("loc-{doc}")),
        target_container_id: "c-dst".to_owned(),
        source_container_id: Some("c-src".to_owned()),
        replace_linked_containers: replace,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: LocalIntentSyncStatus::Denied,
        hold,
        failure_code: Some("two_factor_required".to_owned()),
        last_error: Some("2fa required".to_owned()),
        last_attempted_at: Some(now.to_owned()),
        created_at: now.to_owned(),
        updated_at: now.to_owned(),
    };
    upsert_local_intent(
        &mut conn,
        &mk("i-rep", "doc-rep", true, LocalIntentHold::None),
    )
    .unwrap();
    replace_intent_link_targets(
        &mut conn,
        "i-rep",
        "i-rep",
        &[
            (IntentLinkOperation::Link, "c-dst".to_owned()),
            (IntentLinkOperation::Unlink, "c-old".to_owned()),
        ],
    )
    .unwrap();
    upsert_local_intent(
        &mut conn,
        &mk("i-unl", "doc-unl", false, LocalIntentHold::None),
    )
    .unwrap();
    replace_intent_link_targets(
        &mut conn,
        "i-unl",
        "i-unl",
        &[(IntentLinkOperation::Unlink, "c-old".to_owned())],
    )
    .unwrap();
    upsert_local_intent(
        &mut conn,
        &mk(
            "i-rec",
            "doc-rec",
            false,
            LocalIntentHold::Held {
                kind: PLACEMENT_RECONCILED_HOLD_KIND.to_owned(),
                since: now.to_owned(),
            },
        ),
    )
    .unwrap();

    assert_eq!(
        wake_two_factor_denied_intents(&mut conn, "2026-04-07T00:09:00.000Z").unwrap(),
        2
    );

    let rep = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-rep")
        .unwrap()
        .unwrap();
    assert_eq!(rep.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!((&rep.failure_code, &rep.last_error), (&None, &None));
    assert!(rep.replace_linked_containers);
    let rep_targets = list_intent_link_targets(&mut conn, &["i-rep".to_owned()]).unwrap();
    assert_eq!(rep_targets.get("i-rep").unwrap().len(), 2);

    let unl = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-unl")
        .unwrap()
        .unwrap();
    assert_eq!(unl.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(
        list_intent_link_targets(&mut conn, &["i-unl".to_owned()])
            .unwrap()
            .get("i-unl")
            .unwrap()
            .len(),
        1
    );

    // Reconciled placement with cleared targets MUST remain Denied (never woken to legacy fallback).
    let rec = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-rec")
        .unwrap()
        .unwrap();
    assert_eq!(rec.sync_status, LocalIntentSyncStatus::Denied);
    assert_eq!(rec.failure_code.as_deref(), Some("two_factor_required"));
}
