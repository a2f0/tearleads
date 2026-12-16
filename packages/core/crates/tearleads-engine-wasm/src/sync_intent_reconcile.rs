//! Parent-lane reconciliation helpers for held `slot_taken` and
//! `destination_deleted` / tombstoned `container.create` intents.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
    reset_local_intent_to_pending_cas, settle_quarantined_container_create_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};

use crate::sync_intent_select::MAX_INTENT_SCAN;

/// Reconciles `container.create` intents held with `slot_taken` under `parent_id`
/// after `parent_id`'s remote child listing finishes:
/// - If a synced sibling now owns the same `system_slot`, transitions the local
///   duplicate intent to `Blocked` (`system_slot_taken`) so it is visible and
///   discardable instead of silently stuck `Pending`.
/// - Otherwise clears the `slot_taken` hold so replay can retry cleanly,
///   returning `true` when at least one intent became retry-eligible.
#[inline(never)]
pub(crate) fn reconcile_slot_taken_intents_for_parent<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
    now_iso: &str,
) -> bool {
    let Ok(intents) = list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    ) else {
        return false;
    };
    let held_for_parent: Vec<LocalIntentRecord> = intents
        .into_iter()
        .filter(|i| {
            i.target_container_id == parent_id
                && matches!(
                    i.hold,
                    LocalIntentHold::Held { ref kind, .. } if kind == "slot_taken"
                )
        })
        .collect();
    if held_for_parent.is_empty() {
        return false;
    }
    let Ok(all) = list_all_containers(storage) else {
        return false;
    };
    let mut should_replay = false;
    for intent in held_for_parent {
        let slot = all
            .iter()
            .find(|c| c.id == intent.subject_id)
            .and_then(|c| c.system_slot.as_deref());
        let remote_owns_slot = slot.is_some_and(|want| {
            all.iter().any(|c| {
                c.id != intent.subject_id
                    && c.parent_id.as_deref() == Some(parent_id)
                    && c.server_created_at.is_some()
                    && c.system_slot.as_deref() == Some(want)
            })
        });
        if remote_owns_slot {
            let _ = record_local_intent_error_cas(
                storage,
                &RecordIntentErrorCas {
                    lane: LocalIntentLane::ContainerCreate,
                    subject_id: &intent.subject_id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    sync_status: LocalIntentSyncStatus::Blocked,
                    failure_code: Some("system_slot_taken"),
                    last_error: "A synced folder already owns this system slot under the parent.",
                    hold: Some(&LocalIntentHold::None),
                    now_iso,
                },
            );
        } else if record_local_intent_hold_cas(
            storage,
            LocalIntentLane::ContainerCreate,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
            &LocalIntentHold::None,
            now_iso,
        )
        .unwrap_or(false)
        {
            should_replay = true;
        }
    }
    should_replay
}

/// Reconciles `container.create` intents after any parent-lane discovery pass:
/// - Any `Pending` or `Unavailable(destination_deleted)` intent whose container
///   row was quarantined (`get_container == None`) is settled atomically
///   (dropping an unedited birth metadata seed or retaining >1 offline edits in
///   `dormant_container_metadata`).
/// - Any `Unavailable(destination_deleted)` intent whose container was just
///   hydrated as live (`server_created_at.is_some()`) is reset to `Pending` so
///   the next `LocalIntents` pass adopts it through verified birth-lineage check.
///
/// Returns `true` when at least one intent was reset to `Pending` and needs replay.
#[inline(never)]
pub(crate) fn reconcile_deleted_create_intents_after_parent_lane<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: Option<&str>,
    tombstoned_container_ids: &[String],
    hydrated_container_ids: &[String],
    now_iso: &str,
) -> bool {
    let tombstoned: BTreeSet<&str> = tombstoned_container_ids
        .iter()
        .map(String::as_str)
        .collect();
    let hydrated: BTreeSet<&str> = hydrated_container_ids.iter().map(String::as_str).collect();
    let mut should_replay = false;

    if let Ok(unavailable) = list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Unavailable,
        MAX_INTENT_SCAN,
    ) {
        for intent in unavailable {
            if intent.failure_code.as_deref() != Some("destination_deleted") {
                continue;
            }
            let same_parent = parent_id == Some(intent.target_container_id.as_str());
            let was_tombstoned = tombstoned.contains(intent.subject_id.as_str());
            let was_hydrated = hydrated.contains(intent.subject_id.as_str());
            if !same_parent && !was_tombstoned && !was_hydrated {
                continue;
            }
            match get_container(storage, &intent.subject_id) {
                Ok(None) => {
                    let _ = settle_quarantined_container_create_cas(storage, &intent, now_iso);
                }
                Ok(Some(ctr))
                    if ctr.server_created_at.is_some()
                        && reset_local_intent_to_pending_cas(
                            storage,
                            LocalIntentLane::ContainerCreate,
                            &intent.subject_id,
                            &intent.id,
                            &intent.updated_at,
                            now_iso,
                        )
                        .unwrap_or(false) =>
                {
                    should_replay = true;
                }
                _ => {}
            }
        }
    }

    if !tombstoned.is_empty()
        && let Ok(pending) = list_local_intents_by_lane_status_bounded(
            storage,
            LocalIntentLane::ContainerCreate,
            LocalIntentSyncStatus::Pending,
            MAX_INTENT_SCAN,
        )
    {
        for intent in pending {
            if !tombstoned.contains(intent.subject_id.as_str()) {
                continue;
            }
            if matches!(get_container(storage, &intent.subject_id), Ok(None)) {
                let _ = settle_quarantined_container_create_cas(storage, &intent, now_iso);
            }
        }
    }

    should_replay
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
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
    use tearleads_client::repos::intents::{list_all_local_intents, upsert_local_intent};
    use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

    use crate::host_bridge::HostStoragePort;
    use crate::test_host::NativeCallbackHost;

    fn make_ctr(
        id: &str,
        parent_id: &str,
        slot: Option<&str>,
        synced: bool,
        now: &str,
    ) -> ContainerRecord {
        ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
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
    ) {
        upsert_local_intent(
            storage,
            &LocalIntentRecord {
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
            },
        )
        .unwrap();
    }

    fn seed_meta_updates(
        storage: &mut HostStoragePort<'_, NativeCallbackHost>,
        container_id: &str,
        update_count: usize,
        now: &str,
    ) {
        let doc = DocumentRecord {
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
        };
        let _ = upsert_document(storage, &doc).unwrap();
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
        seed_create_intent(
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
        let all = list_all_local_intents(&mut storage, 64).unwrap();
        let released = all.iter().find(|i| i.subject_id == "local-free").unwrap();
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
        let all2 = list_all_local_intents(&mut storage, 64).unwrap();
        let blocked = all2.iter().find(|i| i.subject_id == "local-dup").unwrap();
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

        // 1. Unedited quarantined folder (1 birth seed): intent + container-metadata cleaned.
        upsert_container(
            &mut storage,
            &make_ctr("del-seed", parent, None, false, now),
        )
        .unwrap();
        seed_meta_updates(&mut storage, "del-seed", 1, now);
        seed_create_intent(
            &mut storage,
            "del-seed",
            parent,
            LocalIntentSyncStatus::Unavailable,
            LocalIntentHold::None,
            Some("destination_deleted"),
            now,
        );
        let _ = quarantine_containers_discovery(&mut storage, &[("del-seed", now)]).unwrap();

        // 2. Quarantined folder with extra offline metadata edit (2 queued updates): retained dormant.
        upsert_container(
            &mut storage,
            &make_ctr("del-edited", parent, None, false, now),
        )
        .unwrap();
        seed_meta_updates(&mut storage, "del-edited", 2, now);
        seed_create_intent(
            &mut storage,
            "del-edited",
            parent,
            LocalIntentSyncStatus::Pending,
            LocalIntentHold::None,
            None,
            now,
        );
        let _ = quarantine_containers_discovery(&mut storage, &[("del-edited", now)]).unwrap();

        // 3. False-alarm 404 whose container is later hydrated live: reset back to Pending.
        upsert_container(
            &mut storage,
            &make_ctr("live-back", parent, None, true, now),
        )
        .unwrap();
        seed_create_intent(
            &mut storage,
            "live-back",
            parent,
            LocalIntentSyncStatus::Unavailable,
            LocalIntentHold::None,
            Some("destination_deleted"),
            now,
        );

        let should_replay = reconcile_deleted_create_intents_after_parent_lane(
            &mut storage,
            Some(parent),
            &["del-seed".to_owned(), "del-edited".to_owned()],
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
        let dormant = list_dormant_container_metadata_by_org(&mut storage, "org-1").unwrap();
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
}
