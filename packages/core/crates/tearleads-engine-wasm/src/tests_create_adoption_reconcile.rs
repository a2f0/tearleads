//! Parent-lane reconciliation and post-hydration placement settlement tests for
//! [`super`] (`reconcile_slot_taken_intents_for_parent`,
//! `reconcile_deleted_create_intents_after_parent_lane`,
//! `settle_container_create_intent_cas`, `settle_quarantined_container_create_cas`).

use super::*;
use tearleads_client::repos::container_reconcile::list_dormant_container_metadata_by_org;
use tearleads_client::repos::containers::{
    ContainerRecord, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::intent_ops::{
    AdoptionPlacementInput, SettleContainerCreateInput, get_local_intent,
    new_container_move_intent, settle_container_create_intent_cas,
};
use tearleads_client::repos::intents::{list_all_local_intents, upsert_local_intent};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;

const ORG: &str = "org-1";

fn create_intent(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
) -> Option<LocalIntentRecord> {
    get_local_intent(storage, LocalIntentLane::ContainerCreate, id).unwrap()
}

fn move_intent(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
) -> Option<LocalIntentRecord> {
    get_local_intent(storage, LocalIntentLane::ContainerMove, id).unwrap()
}

fn make_ctr(
    id: &str,
    parent_id: &str,
    slot: Option<&str>,
    synced: bool,
    now: &str,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: ORG.to_owned(),
        parent_id: Some(parent_id.to_owned()),
        metadata_document_id: synced.then(|| format!("meta-{id}")),
        system_slot: slot.map(str::to_owned),
        display_name: Some("Folder".to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        local_created_at: now.to_owned(),
        local_updated_at: now.to_owned(),
        server_created_at: synced.then(|| now.to_owned()),
        server_updated_at: synced.then(|| now.to_owned()),
    }
}

fn seed_create_intent(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    parent_id: &str,
    status: LocalIntentSyncStatus,
    hold: LocalIntentHold,
    failure_code: Option<&str>,
    now: &str,
) -> LocalIntentRecord {
    let rec = LocalIntentRecord {
        id: format!("intent-{id}"),
        lane: LocalIntentLane::ContainerCreate,
        intent_type: "container.create".to_owned(),
        subject_id: id.to_owned(),
        local_id: None,
        target_container_id: parent_id.to_owned(),
        source_container_id: None,
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: status,
        hold,
        failure_code: failure_code.map(str::to_owned),
        last_error: failure_code.map(|_| "err".to_owned()),
        last_attempted_at: None,
        created_at: now.to_owned(),
        updated_at: now.to_owned(),
    };
    upsert_local_intent(storage, &rec).unwrap();
    rec
}

fn seed_meta_updates(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    container_id: &str,
    update_count: usize,
    now: &str,
) {
    let _ = upsert_document(
        storage,
        &DocumentRecord {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: container_id.to_owned(),
            document_id: None,
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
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
            updated_at: now.to_owned(),
        },
    )
    .unwrap();
    let updates: Vec<DocumentHistoryUpdate> = (0..update_count)
        .map(|idx| DocumentHistoryUpdate {
            id: format!("row-{container_id}-{idx}"),
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: container_id.to_owned(),
            update_data: format!("AQID-{idx}"),
            created_at: now.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: format!("upd-{container_id}-{idx}"),
                partial: None,
                rekey_count: 0,
            },
        })
        .collect();
    append_history_updates(storage, &updates).unwrap();
}

#[allow(clippy::too_many_arguments)]
fn seed_folder_with_create(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    parent: &str,
    synced: bool,
    meta_updates: usize,
    status: LocalIntentSyncStatus,
    failure_code: Option<&str>,
    now: &str,
) -> LocalIntentRecord {
    upsert_container(storage, &make_ctr(id, parent, None, synced, now)).unwrap();
    if meta_updates > 0 {
        seed_meta_updates(storage, id, meta_updates, now);
    }
    seed_create_intent(
        storage,
        id,
        parent,
        status,
        LocalIntentHold::None,
        failure_code,
        now,
    )
}

fn seed_slot_intent(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    parent_id: &str,
    now: &str,
) {
    upsert_container(
        storage,
        &make_ctr(id, parent_id, Some("contacts"), false, now),
    )
    .unwrap();
    let _ = seed_create_intent(
        storage,
        id,
        parent_id,
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::Held {
            kind: "slot_taken".to_owned(),
            since: now.to_owned(),
        },
        None,
        now,
    );
}

#[test]
fn reconcile_slot_taken_blocks_duplicate_or_releases_transient_hold() {
    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let parent = "root-1";
    let now = "2026-04-07T00:01:00.000Z";
    seed_slot_intent(&mut storage, "local-free", parent, now);
    assert!(reconcile_slot_taken_intents_for_parent(
        &mut storage,
        parent,
        now
    ));
    let released = create_intent(&mut storage, "local-free").unwrap();
    assert_eq!(released.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(released.hold, LocalIntentHold::None);

    seed_slot_intent(&mut storage, "local-dup", parent, now);
    upsert_container(
        &mut storage,
        &make_ctr("remote-contacts", parent, Some("contacts"), true, now),
    )
    .unwrap();
    assert!(!reconcile_slot_taken_intents_for_parent(
        &mut storage,
        parent,
        now
    ));
    let blocked = create_intent(&mut storage, "local-dup").unwrap();
    assert_eq!(blocked.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(blocked.failure_code.as_deref(), Some("system_slot_taken"));
    assert_eq!(blocked.hold, LocalIntentHold::None);
}

#[test]
fn reconcile_deleted_create_cleans_seed_preserves_extra_edits_and_wakes_hydrated() {
    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let parent = "parent-1";
    let now = "2026-04-07T00:01:00.000Z";
    upsert_container(&mut storage, &make_ctr(parent, "root-1", None, true, now)).unwrap();

    let _ = seed_folder_with_create(
        &mut storage,
        "del-seed",
        parent,
        false,
        1,
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    let _ = seed_folder_with_create(
        &mut storage,
        "del-edited",
        parent,
        false,
        2,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    let _ =
        quarantine_containers_discovery(&mut storage, &[("del-seed", now), ("del-edited", now)])
            .unwrap();

    let _ = seed_folder_with_create(
        &mut storage,
        "live-back",
        parent,
        true,
        0,
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );

    let should_replay = reconcile_deleted_create_intents_after_parent_lane(
        &mut storage,
        &[
            ("del-seed".to_owned(), Some(ORG.to_owned())),
            ("del-edited".to_owned(), Some(ORG.to_owned())),
        ],
        &["live-back".to_owned()],
        now,
    );
    assert!(should_replay);

    let intents = list_all_local_intents(&mut storage, 64).unwrap();
    assert!(!intents.iter().any(|i| i.subject_id == "del-seed"));
    assert!(!intents.iter().any(|i| i.subject_id == "del-edited"));
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, "del-seed")
            .unwrap()
            .is_none()
    );
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, "del-edited")
            .unwrap()
            .is_some()
    );
    let dormant = list_dormant_container_metadata_by_org(&mut storage, ORG).unwrap();
    assert_eq!(dormant.len(), 1);
    assert_eq!(dormant[0].container_id, "del-edited");

    let woken = intents
        .iter()
        .find(|i| i.subject_id == "live-back")
        .expect("live-back reset to pending");
    assert_eq!(woken.sync_status, LocalIntentSyncStatus::Pending);
    assert!(woken.failure_code.is_none());
    assert!(woken.last_error.is_none());
}

#[test]
fn reconcile_deleted_create_avoids_empty_page_loop_and_preserves_revoked_work() {
    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:02:00.000Z";
    upsert_container(&mut storage, &make_ctr("drafts", "root-1", None, true, now)).unwrap();

    // 1. Previously hydrated row + Unavailable(destination_deleted) + empty parent page
    //    must NOT reset to Pending (prevents retry/crawl tight loop).
    let _ = seed_folder_with_create(
        &mut storage,
        "moved-purged",
        "drafts",
        true,
        0,
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    assert!(!reconcile_deleted_create_intents_after_parent_lane(
        &mut storage,
        &[],
        &[],
        now
    ));
    assert_eq!(
        create_intent(&mut storage, "moved-purged")
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Unavailable
    );

    // 2. Access-revoked / pure-descendant quarantine (`explicit_deleted = []`)
    //    must preserve both local_intents and birth container-metadata (`LocalWorkSurvives`).
    let _ = seed_folder_with_create(
        &mut storage,
        "revoked-child",
        "drafts",
        false,
        1,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    let _ = quarantine_containers_discovery(&mut storage, &[("revoked-child", now)]).unwrap();
    assert!(!reconcile_deleted_create_intents_after_parent_lane(
        &mut storage,
        &[],
        &[],
        now
    ));
    assert!(create_intent(&mut storage, "revoked-child").is_some());
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, "revoked-child")
            .unwrap()
            .is_some()
    );
}

#[test]
fn reconcile_deleted_create_uses_pre_deletion_org_when_parent_deleted() {
    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:02:00.000Z";
    upsert_container(
        &mut storage,
        &make_ctr("gone-parent", "root-1", None, true, now),
    )
    .unwrap();
    let orphan = seed_folder_with_create(
        &mut storage,
        "edited-orphan",
        "gone-parent",
        false,
        2,
        LocalIntentSyncStatus::Unavailable,
        Some("container_not_found"),
        now,
    );
    let _ = quarantine_containers_discovery(&mut storage, &[("gone-parent", now)]).unwrap();

    // Without a resolved org id, refuse to delete the create intent so offline edits stay reachable.
    assert!(!settle_quarantined_container_create_cas(&mut storage, &orphan, None, now).unwrap());
    assert!(create_intent(&mut storage, "edited-orphan").is_some());

    // With pre-deletion org id captured before quarantine (and legacy `container_not_found`),
    // settle the intent and write `dormant_container_metadata` for Recovery Folders.
    assert!(!reconcile_deleted_create_intents_after_parent_lane(
        &mut storage,
        &[("edited-orphan".to_owned(), Some(ORG.to_owned()))],
        &[],
        now,
    ));
    assert!(create_intent(&mut storage, "edited-orphan").is_none());
    let dormant = list_dormant_container_metadata_by_org(&mut storage, ORG).unwrap();
    assert!(dormant.iter().any(|d| d.container_id == "edited-orphan"));
}

fn settle_adopted_with_queued_move(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    cid: &str,
    queued_target: &str,
    remote_parent: &str,
    now: &str,
) {
    let create = seed_folder_with_create(
        storage,
        cid,
        queued_target,
        true,
        0,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    upsert_local_intent(
        storage,
        &new_container_move_intent(
            format!("mv-{cid}"),
            cid,
            queued_target,
            "drafts".to_owned(),
            false,
            now.to_owned(),
            now,
        ),
    )
    .unwrap();
    let hash = "a".repeat(64);
    assert!(
        settle_container_create_intent_cas(
            storage,
            &SettleContainerCreateInput {
                container_id: cid,
                expected_id: &create.id,
                expected_updated_at: &create.updated_at,
                remote_container_id: cid,
                remote_metadata_document_id: &format!("meta-{cid}"),
                remote_metadata_access_state_hash: &hash,
                server_timestamp: now,
                now_iso: now,
                adoption_placement: Some(AdoptionPlacementInput {
                    birth_parent_id: "drafts",
                    remote_parent_id: remote_parent,
                    desired_parent_id: "drafts",
                    owed_move_intent_id: None,
                }),
            },
        )
        .unwrap()
    );
}

#[test]
fn adopted_create_settlement_drops_matching_queued_move_and_rebases_divergent_move() {
    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:03:00.000Z";
    for id in ["drafts", "archive", "work"] {
        upsert_container(&mut storage, &make_ctr(id, "root-1", None, true, now)).unwrap();
    }

    settle_adopted_with_queued_move(&mut storage, "sub-match", "archive", "archive", now);
    assert!(move_intent(&mut storage, "sub-match").is_none());
    let matched = get_container(&mut storage, "sub-match").unwrap().unwrap();
    assert_eq!(matched.parent_id.as_deref(), Some("archive"));

    settle_adopted_with_queued_move(&mut storage, "sub-rebase", "work", "archive", now);
    let rebased = move_intent(&mut storage, "sub-rebase").expect("divergent move survives");
    assert_eq!(rebased.target_container_id, "work");
    assert_eq!(rebased.source_container_id.as_deref(), Some("archive"));
    let moved = get_container(&mut storage, "sub-rebase").unwrap().unwrap();
    assert_eq!(moved.parent_id.as_deref(), Some("work"));
}
