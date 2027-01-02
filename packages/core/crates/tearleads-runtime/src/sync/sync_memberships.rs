//! Background `GET /organization-memberships` reconciliation and pause
//! application driven by `known_containers_ack` revision mismatches and
//! `organization_memberships_changed` WebSocket hints.

use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::org_ops::{
    delete_ordinary_org_provisioning_attempt_by_organization_id, read_org_sync_pauses,
    write_org_sync_pauses,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_engine::admin::org_grants::{
    OrganizationMembership, OrganizationMembershipsList, list_organization_memberships,
};
use tearleads_engine::sync::coordinator::SyncEngine;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

/// Loads `organization_sync_pauses` from SQLite into `engine`, marking pauses read-failed (fail-closed) on any SQL error.
pub(crate) fn load_org_pauses_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    engine: &mut SyncEngine,
) {
    match read_org_sync_pauses(storage) {
        Ok(paused) => engine.load_organization_pauses(paused),
        Err(_) => engine.mark_organization_pauses_read_failed(),
    }
}

/// Tracks pending background `GET /organization-memberships` refreshes and the
/// most recently applied membership list for status/pause reconciliation.
#[derive(Debug, Default)]
pub(crate) struct OrganizationMembershipsState {
    pub(crate) refresh_pending: bool,
    pub(crate) applied: Vec<OrganizationMembership>,
}

impl OrganizationMembershipsState {
    pub(crate) fn clear(&mut self) {
        self.refresh_pending = false;
        self.applied.clear();
    }
}

/// Result of reconciling server-reported membership pause flags into local
/// `organization_sync_pauses`.
pub(crate) struct AppliedMembershipsPauses {
    pub(crate) paused: StringSet,
    pub(crate) changed: bool,
    pub(crate) resumed_any: bool,
}

/// Applies server membership `syncPaused` flags to local SQLite
/// `organization_sync_pauses` inside a savepoint:
/// - Pauses on non-personal organizations follow the user to every device.
/// - Pauses on the caller's personal organization stay in force only when
///   already paused locally (a new device needs its personal org to start).
/// - Resuming (`syncPaused == false`) always applies everywhere.
pub(crate) fn reconcile_membership_pauses_in_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    memberships: &[OrganizationMembership],
) -> Result<AppliedMembershipsPauses, RepoError> {
    run_in_savepoint(storage, "apply_org_memberships_pauses", |tx| {
        let current = read_org_sync_pauses(tx)?;
        let next_paused: StringSet = tearleads_core::canonical::StringSet::from_iter(
            memberships
                .iter()
                .filter(|m| {
                    m.sync_paused
                        && (!m.is_personal_organization_owner
                            || current.contains(&m.organization_id))
                })
                .map(|m| m.organization_id.clone()),
        );
        let changed = next_paused != current;
        let resumed_any = current.difference(&next_paused).next().is_some();
        if changed {
            write_org_sync_pauses(tx, &next_paused)?;
        }
        Ok(AppliedMembershipsPauses {
            paused: next_paused,
            changed,
            resumed_any,
        })
    })
}

pub(crate) fn parse_memberships_list_from_payload(
    payload: &Value,
) -> Option<OrganizationMembershipsList> {
    let arr = payload.get("memberships")?.as_array()?;
    let mut memberships = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        memberships.push(OrganizationMembership {
            organization_id: obj.get("organizationId")?.as_str()?.to_owned(),
            is_personal_organization_owner: obj.get("isPersonalOrganizationOwner")?.as_bool()?,
            sync_paused: obj.get("syncPaused")?.as_bool()?,
            leave_requested_at: obj
                .get("leaveRequestedAt")
                .and_then(Value::as_str)
                .map(str::to_owned),
        });
    }
    let revision = payload
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    Some(OrganizationMembershipsList {
        memberships,
        revision,
    })
}

impl WasmSyncRuntime {
    pub(crate) fn try_start_background_memberships_refresh(
        &mut self,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let Some(session_user_id) = self.engine.session().map(|s| s.user_id.clone()) else {
            return;
        };
        // Drop held revision before starting the read so a failed read leaves no
        // stale revision for the next acknowledgement (`organizationMemberships.ts`).
        self.engine
            .realtime_mut()
            .set_applied_memberships_revision(None);
        let Ok(request) = self.capture_admin_get(now_ms, "/organization-memberships") else {
            return;
        };
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::RefreshOrganizationMemberships {
                request_id,
                session_user_id: Some(session_user_id),
            }),
            effects,
        );
        effects.push(HostEffect::SendHttp {
            request_id,
            request,
        });
    }

    pub(crate) fn finish_background_memberships_refresh<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        expected_user_id: Option<&str>,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        if self.engine.session().map(|s| s.user_id.as_str()) != expected_user_id {
            return;
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let Ok(mut client) = self.build_step_sync_client(&mut http, &clock) else {
            return;
        };
        let Ok(list) = list_organization_memberships(&mut client) else {
            return;
        };
        let mut storage = HostStoragePort::new(host);
        let Ok(applied_pauses) =
            reconcile_membership_pauses_in_storage(&mut storage, &list.memberships)
        else {
            return;
        };
        // A restore can bring old pauses back under a list that has not changed.
        let changed = applied_pauses.changed || self.memberships.applied != list.memberships;
        let refusals_changed = self.apply_reconciled_memberships(host, list, applied_pauses);
        self.reconcile_declared_organization(host, effects);
        if changed || refusals_changed {
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: vec![
                    "org-manager".to_owned(),
                    "system-monitor".to_owned(),
                    "runtime".to_owned(),
                ],
            });
        }
    }

    pub(crate) fn on_list_user_organizations_committed<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        payload: &Value,
    ) {
        let Some(list) = parse_memberships_list_from_payload(payload) else {
            return;
        };
        let mut storage = HostStoragePort::new(host);
        if !list.memberships.is_empty()
            && let Some(user_id) = self.engine.session().map(|s| s.user_id.as_str())
        {
            let _ = run_in_savepoint(&mut storage, "clear_known_org_attempts", |tx| {
                for membership in &list.memberships {
                    let _ = delete_ordinary_org_provisioning_attempt_by_organization_id(
                        tx,
                        user_id,
                        &membership.organization_id,
                    )?;
                }
                Ok(())
            });
        }
        let Ok(applied_pauses) =
            reconcile_membership_pauses_in_storage(&mut storage, &list.memberships)
        else {
            return;
        };
        let _ = self.apply_reconciled_memberships(host, list, applied_pauses);
    }

    fn apply_reconciled_memberships<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        list: OrganizationMembershipsList,
        applied_pauses: AppliedMembershipsPauses,
    ) -> bool {
        let paused_snapshot = applied_pauses.paused.clone();
        if applied_pauses.changed {
            for paused_org in &applied_pauses.paused {
                self.org_read_model_syncs.clear_org(paused_org);
                self.checks.org_policy_warm.clear_org(paused_org);
            }
            self.engine.load_organization_pauses(applied_pauses.paused);
            if applied_pauses.resumed_any {
                let mut storage = HostStoragePort::new(host);
                let mut rng = HostRng::new(host);
                self.enqueue_durable_pending_syncs(&mut storage, &mut rng, false);
                self.engine.request_container_crawl(None);
                self.engine.request_local_intents_replay();
                if let Some(active) = self.active_organization_id().map(str::to_owned) {
                    self.schedule_active_org_policy_warm(&active);
                }
            }
        }
        self.memberships.applied = list.memberships;
        if self
            .memberships
            .applied
            .iter()
            .any(|m| m.is_personal_organization_owner)
        {
            self.personal_org_rotation.apply(
                crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent::LocalCheckWanted,
            );
        }
        let refusals_changed =
            self.sync_shared_org_rotation_memberships(host.now_ms(), &paused_snapshot);
        self.engine
            .realtime_mut()
            .set_applied_memberships_revision(Some(list.revision));
        refusals_changed
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tearleads_client::repos::org_ops::{read_org_sync_pauses, write_org_sync_pauses};
    use tearleads_core::canonical::StringSet;
    use tearleads_engine::admin::org_grants::OrganizationMembership;

    use super::{parse_memberships_list_from_payload, reconcile_membership_pauses_in_storage};
    use crate::host_bridge::HostStoragePort;
    use crate::proto_system::migrate_schema_core;
    use crate::session_state::WasmEngineState;
    use crate::test_host::FaultySqlHost;

    fn membership(id: &str, personal: bool, paused: bool) -> OrganizationMembership {
        OrganizationMembership {
            organization_id: id.to_owned(),
            is_personal_organization_owner: personal,
            sync_paused: paused,
            leave_requested_at: None,
        }
    }

    fn set(ids: &[&str]) -> StringSet {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    /// Applies `list` to a device that has paused `stored`. Returns what it has paused
    /// then, whether that changed, and whether an organization was resumed.
    fn reconcile(stored: &[&str], list: &[OrganizationMembership]) -> (StringSet, bool, bool) {
        let host = FaultySqlHost::open_memory().unwrap();
        migrate_schema_core(&host, &mut WasmEngineState::default()).unwrap();
        let mut storage = HostStoragePort::new(&host);
        write_org_sync_pauses(&mut storage, &set(stored)).unwrap();
        let applied = reconcile_membership_pauses_in_storage(&mut storage, list).unwrap();
        assert_eq!(read_org_sync_pauses(&mut storage).unwrap(), applied.paused);
        (applied.paused, applied.changed, applied.resumed_any)
    }

    #[test]
    fn the_pauses_of_the_list_replace_the_stored_ones() {
        let list = [
            membership("resumed", false, false),
            membership("paused", false, true),
            membership("new", false, true),
        ];
        assert_eq!(
            reconcile(&["resumed", "paused", "left"], &list),
            (set(&["paused", "new"]), true, true)
        );
        assert_eq!(
            reconcile(&["paused"], &list),
            (set(&["paused", "new"]), true, false)
        );
        assert_eq!(
            reconcile(&["paused", "new"], &list),
            (set(&["paused", "new"]), false, false)
        );
    }

    #[test]
    fn a_pause_of_the_personal_organization_stays_on_its_device() {
        let paused = [membership("personal", true, true)];
        assert_eq!(reconcile(&[], &paused), (set(&[]), false, false));
        assert_eq!(
            reconcile(&["personal"], &paused),
            (set(&["personal"]), false, false)
        );
        // Resuming it applies everywhere.
        let resumed = [membership("personal", true, false)];
        assert_eq!(reconcile(&["personal"], &resumed), (set(&[]), true, true));
    }

    #[test]
    fn parse_memberships_list_requires_non_empty_revision() {
        let valid = json!({
            "memberships": [{
                "organizationId": "org-1",
                "isPersonalOrganizationOwner": true,
                "syncPaused": false,
                "leaveRequestedAt": null,
            }],
            "revision": "rev-1",
        });
        let parsed = parse_memberships_list_from_payload(&valid).expect("valid payload");
        assert_eq!(parsed.revision, "rev-1");
        assert_eq!(parsed.memberships.len(), 1);

        for invalid in [
            json!({ "memberships": [] }),
            json!({ "memberships": [], "revision": null }),
            json!({ "memberships": [], "revision": "" }),
        ] {
            assert!(
                parse_memberships_list_from_payload(&invalid).is_none(),
                "expected refusal for payload {invalid}"
            );
        }
    }
}
