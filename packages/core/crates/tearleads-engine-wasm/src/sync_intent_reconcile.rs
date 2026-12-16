//! Parent-lane reconciliation helpers for held `slot_taken` `container.create`
//! intents.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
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

/// Phase-2 widening for `409 -> 404` parked creates: once a target/source parent
/// lane completes without hydrating or tombstoning the folder, widens once per
/// parked intent revision to the remaining cached synced parents in that org.
pub(crate) fn collect_widened_org_parents_for_deleted_creates<S: StoragePort + ?Sized>(
    storage: &mut S,
    finished_parent_id: &str,
    already_widened: &mut BTreeSet<String>,
) -> BTreeSet<String> {
    let mut widened = BTreeSet::new();
    let Ok(intents) = list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Unavailable,
        MAX_INTENT_SCAN,
    ) else {
        return widened;
    };
    let mut all_containers = None;
    for intent in intents {
        if !matches!(
            intent.failure_code.as_deref(),
            Some("destination_deleted" | "container_not_found")
        ) || (intent.target_container_id != finished_parent_id
            && intent.source_container_id.as_deref() != Some(finished_parent_id))
        {
            continue;
        }
        let mut rev = intent.id;
        rev.push(':');
        rev.push_str(&intent.updated_at);
        if already_widened.contains(&rev) {
            continue;
        }
        let all = if let Some(ref list) = all_containers {
            list
        } else {
            let Ok(list) = list_all_containers(storage) else {
                return widened;
            };
            all_containers.insert(list)
        };
        let find_org = |cid: &str| {
            all.iter()
                .find(|c| c.id == cid && !c.organization_id.is_empty())
                .map(|c| c.organization_id.as_str())
        };
        let Some(org_id) = find_org(&intent.subject_id)
            .or_else(|| find_org(&intent.target_container_id))
            .or_else(|| intent.source_container_id.as_deref().and_then(find_org))
        else {
            continue;
        };
        for ctr in all {
            if ctr.organization_id == org_id
                && ctr.server_created_at.is_some()
                && ctr.id != finished_parent_id
                && ctr.id != intent.subject_id
                && ctr.id != intent.target_container_id
                && Some(ctr.id.as_str()) != intent.source_container_id.as_deref()
            {
                widened.insert(ctr.id.clone());
            }
        }
        already_widened.insert(rev);
    }
    widened
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
#[path = "tests_create_adoption_reconcile.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod widening_tests {
    use std::collections::BTreeSet;
    use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
    use tearleads_client::repos::intents::{LocalIntentSyncStatus, upsert_local_intent};

    use super::collect_widened_org_parents_for_deleted_creates;
    use super::tests::{make_ctr, seed_create_intent_only};
    use crate::host_bridge::HostStoragePort;
    use crate::test_host::NativeCallbackHost;

    #[test]
    fn deleted_create_widens_to_remaining_org_parents_once_per_parked_revision() {
        let (host, _state) = crate::tests_mutations::setup_local_root();
        let mut storage = HostStoragePort::new(&host);
        let now = "2026-04-07T00:03:00.000Z";
        for (id, synced) in [
            ("folder-a", true),
            ("folder-b", true),
            ("archive", true),
            ("trash", true),
            ("local-only", false),
        ] {
            upsert_container(&mut storage, &make_ctr(id, "root-1", None, synced, now)).unwrap();
        }
        let mut other_org = make_ctr("other-org-folder", "other-root", None, true, now);
        other_org.organization_id = "org-2".to_owned();
        upsert_container(&mut storage, &other_org).unwrap();
        let mut root_ctr = make_ctr("root-1", "root-1", None, true, now);
        root_ctr.parent_id = None;
        upsert_container(&mut storage, &ContainerRecord { ..root_ctr }).unwrap();

        let mut rec = seed_create_intent_only(
            &mut storage,
            "child-del",
            "folder-a",
            LocalIntentSyncStatus::Unavailable,
            Some("destination_deleted"),
            now,
        );
        rec.source_container_id = Some("folder-b".to_owned());
        upsert_local_intent(&mut storage, &rec).unwrap();

        let mut widened = BTreeSet::new();
        let collect = |st: &mut HostStoragePort<'_, NativeCallbackHost>,
                       pid: &str,
                       w: &mut BTreeSet<String>|
         -> Vec<String> {
            collect_widened_org_parents_for_deleted_creates(st, pid, w)
                .into_iter()
                .collect()
        };
        assert_eq!(
            collect(&mut storage, "folder-a", &mut widened),
            vec!["archive", "root-1", "trash"]
        );
        assert_eq!(
            collect(&mut storage, "folder-b", &mut widened),
            Vec::<String>::new()
        );
        rec.updated_at = "2026-04-07T00:04:00.000Z".to_owned();
        upsert_local_intent(&mut storage, &rec).unwrap();
        assert_eq!(
            collect(&mut storage, "folder-a", &mut widened),
            vec!["archive", "root-1", "trash"]
        );
    }

    fn drive_two_step_adoption_with_sibling(
        host: &NativeCallbackHost,
        state: &mut crate::WasmEngineState,
        folder_f: &str,
        ctr_batch: &serde_json::Value,
        doc_batch: &serde_json::Value,
        peer_seed: &str,
    ) -> (String, serde_json::Value) {
        use crate::tests_intent_replay_extra::{OTHER_ROOT, first_http_body_utf8};
        use crate::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
        use serde_json::json;

        host.advance_ms(10);
        let sibling_id = call_ok(
            host,
            state,
            "createChildContainer",
            &json!({ "parentId": OTHER_ROOT, "organizationId": "org-other", "name": "SiblingDrains", "runtimePeerSeed": peer_seed }),
        )["container"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let s1 = call_ok(host, state, "syncStep", &json!({}));
        let (req1, _, url1, _) = find_http_effect(&s1).expect("folder_f container query");
        assert!(
            url1.contains("/containers/writer-projections/query")
                && first_http_body_utf8(&s1).contains(folder_f)
        );
        let s2 = deliver_http_json(host, state, req1, 200, ctr_batch);
        let (req2, _, url2, _) = find_http_effect(&s2).expect("folder_f metadata doc query");
        assert!(url2.contains("/documents/writer-projections/query"));
        let after = deliver_http_json(host, state, req2, 200, doc_batch);
        (sibling_id, after)
    }

    #[test]
    fn unbreakable_adoption_cycle_defers_create_and_drains_sibling_write() {
        use tearleads_client::repos::containers::get_container;
        use tearleads_client::repos::intent_ops::get_local_intent;
        use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};

        use crate::tests_child_projection_fixtures::build_adopted_child_projection_batch;
        use crate::tests_intent_replay_extra::{
            assert_other_org_runs_and_parks, hydrated_child, upsert_other_org_root,
            upsert_synced_ctr,
        };
        use crate::tests_live_sync::{ORG_ID, setup_authed_engine};
        use crate::tests_mutations::ROOT_ID;

        const STUCK_CHILD: &str = "20000000-0000-4000-8000-000000000099";
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        upsert_other_org_root(&host, &mut state);
        let folder_f = hydrated_child(&host, &mut state, "CyclicFolder");
        upsert_synced_ctr(
            &host,
            &mut state,
            STUCK_CHILD,
            Some(&folder_f),
            "StuckChild",
            None,
        );
        {
            let mut storage = HostStoragePort::new(&host);
            let mut intent =
                get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &folder_f)
                    .unwrap()
                    .unwrap();
            intent.target_container_id = STUCK_CHILD.to_owned();
            upsert_local_intent(&mut storage, &intent).unwrap();
        }
        let (ctr_batch, doc_batch) =
            build_adopted_child_projection_batch(&host, ORG_ID, STUCK_CHILD, &folder_f, &actor);
        let (sibling_id, after_cycle) = drive_two_step_adoption_with_sibling(
            &host,
            &mut state,
            &folder_f,
            &ctr_batch,
            &doc_batch,
            "peer-sib-cyc",
        );
        let mut storage = HostStoragePort::new(&host);
        let f_intent = get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &folder_f)
            .unwrap()
            .unwrap();
        assert_eq!(f_intent.failure_code.as_deref(), Some("container_cycle"));
        assert_eq!(f_intent.sync_status, LocalIntentSyncStatus::Pending);
        assert_other_org_runs_and_parks(&host, &mut state, &after_cycle, &folder_f);
        assert_eq!(
            get_container(&mut storage, &folder_f)
                .unwrap()
                .unwrap()
                .parent_id
                .as_deref(),
            Some(ROOT_ID)
        );
        assert_eq!(
            get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &sibling_id)
                .unwrap()
                .unwrap()
                .sync_status,
            LocalIntentSyncStatus::Denied
        );
    }

    #[test]
    fn hydrated_adoption_keying_failure_parks_records_incident_and_drains_sibling() {
        use tearleads_client::repos::incidents::list_security_incidents;
        use tearleads_client::repos::intent_ops::get_local_intent;
        use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};

        use crate::tests_child_projection_fixtures::build_adopted_child_projection_batch;
        use crate::tests_intent_replay_extra::{
            assert_other_org_runs_and_parks, hydrated_child, upsert_other_org_root,
            upsert_synced_ctr,
        };
        use crate::tests_live_sync::{ORG_ID, setup_authed_engine};
        use crate::tests_live_sync_fixtures::build_doc_projection_fixture;
        use crate::tests_mutations::ROOT_ID;

        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        upsert_other_org_root(&host, &mut state);
        let folder_f = hydrated_child(&host, &mut state, "EquivocatingFolder");
        let (ctr_batch, _) =
            build_adopted_child_projection_batch(&host, ORG_ID, ROOT_ID, &folder_f, &actor);
        // Mint a conflicting root-level manifest for `folder_f` in the metadata doc
        // projection to trigger a real `SyncError::Keying` equivocation failure.
        let bad_doc = build_doc_projection_fixture(
            &host,
            ORG_ID,
            &folder_f,
            &format!("meta-{folder_f}"),
            &actor,
        )
        .projection;
        let (sibling_id, after_keying) = drive_two_step_adoption_with_sibling(
            &host,
            &mut state,
            &folder_f,
            &ctr_batch,
            &bad_doc,
            "peer-sib-key",
        );
        let mut storage = HostStoragePort::new(&host);
        let f_intent = get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &folder_f)
            .unwrap()
            .unwrap();
        assert_eq!(f_intent.sync_status, LocalIntentSyncStatus::Blocked);
        assert_eq!(
            f_intent.failure_code.as_deref(),
            Some("revalidation_refused")
        );
        let incidents = list_security_incidents(&mut storage, 20).unwrap();
        assert!(
            incidents
                .iter()
                .any(|i| i.operation == "container.destination.verify"
                    && i.object_id.as_deref() == Some(folder_f.as_str())),
            "expected security incident for {folder_f}, got {incidents:?}"
        );
        assert_other_org_runs_and_parks(&host, &mut state, &after_keying, &folder_f);
        assert_eq!(
            get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &sibling_id)
                .unwrap()
                .unwrap()
                .sync_status,
            LocalIntentSyncStatus::Denied
        );
    }

    #[test]
    fn wait_parent_listing_preserves_adoption_cooldown_wakeup() {
        use tearleads_client::repos::intents::LocalIntentSyncStatus;

        use crate::host_bridge::EngineHostCallbacks;
        use crate::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
        use crate::tests_intent_replay_extra::{hydrated_child, upsert_synced_ctr};
        use crate::tests_live_sync::setup_authed_engine;
        use crate::tests_mutations::ROOT_ID;

        let (host, mut state, _actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        let cooled = hydrated_child(&host, &mut state, "CooledFolder");
        {
            let mut storage = HostStoragePort::new(&host);
            let mut wait = seed_create_intent_only(
                &mut storage,
                "waiting-child",
                "unlisted-parent",
                LocalIntentSyncStatus::Pending,
                None,
                "2026-04-07T00:00:05.000Z",
            );
            wait.id = "intent-wait".to_owned();
            wait.hold = tearleads_client::repos::intents::LocalIntentHold::Held {
                kind: "awaiting_parent_listing".to_owned(),
                since: "2026-04-07T00:00:05.000Z".to_owned(),
            };
            upsert_local_intent(&mut storage, &wait).unwrap();
            let mut p = make_ctr(
                "unlisted-parent",
                ROOT_ID,
                None,
                true,
                "2026-04-07T00:00:00.000Z",
            );
            p.server_created_at = Some("2026-04-07T00:00:00.000Z".to_owned());
            upsert_container(&mut storage, &p).unwrap();
            let mut c = make_ctr(
                "waiting-child",
                "unlisted-parent",
                None,
                false,
                "2026-04-07T00:00:05.000Z",
            );
            c.system_slot = Some("contacts".to_owned());
            upsert_container(&mut storage, &c).unwrap();
        }
        let now_ms = host.now_ms();
        let sync = state.sync.as_mut().unwrap();
        let retry_at = sync.record_adoption_retry_backoff(&cooled, now_ms);
        match select_next_eligible_intent(sync, &host).unwrap() {
            SelectedIntent::WaitParentListing {
                parent_id,
                cooldown_retry_at,
            } => {
                assert_eq!(parent_id, "unlisted-parent");
                assert_eq!(cooldown_retry_at, Some(retry_at));
            }
            other => panic!(
                "expected WaitParentListing with cooldown_retry_at={retry_at}, got {:?}",
                std::mem::discriminant(&other)
            ),
        }
    }
}
