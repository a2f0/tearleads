//! Background `GET /organization-memberships` reconciliation and pause
//! application driven by `known_containers_ack` revision mismatches and
//! `organization_memberships_changed` WebSocket hints.

use tearleads_core::canonical::{StringMap, StringSet};

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::org_ops::{
    delete_ordinary_org_provisioning_attempt_by_organization_id, read_org_sync_pause_state,
    write_org_sync_pause_change,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_grants::{
    OrganizationMembership, OrganizationMembershipsList, list_organization_memberships,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;
use tearleads_engine::sync::hex_lower;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

/// Loads `organization_sync_pauses` and `organization_sync_resume_resets` from
/// SQLite into `engine`, marking pauses read-failed (fail-closed) on any SQL error.
pub(crate) fn load_org_pauses_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    engine: &mut SyncEngine,
) {
    match read_org_sync_pause_state(storage) {
        Ok(state) => engine.load_organization_pauses(state.paused, state.resume_resets),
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
    pub(crate) resume_resets: StringMap<String>,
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
    mut next_resume_nonce: impl FnMut() -> Result<String, SyncError>,
) -> Result<AppliedMembershipsPauses, SyncError> {
    let mut nonce_err: Option<SyncError> = None;
    let res = run_in_savepoint(storage, "apply_org_memberships_pauses", |tx| {
        let mut current = read_org_sync_pause_state(tx)?;
        let next_paused: StringSet = tearleads_core::canonical::StringSet::from_iter(
            memberships
                .iter()
                .filter(|m| {
                    m.sync_paused
                        && (!m.is_personal_organization_owner
                            || current.paused.contains(&m.organization_id))
                })
                .map(|m| m.organization_id.clone()),
        );
        let newly_paused: Vec<String> = next_paused.difference(&current.paused).cloned().collect();
        let resumed_ids: Vec<String> = current.paused.difference(&next_paused).cloned().collect();
        if newly_paused.is_empty() && resumed_ids.is_empty() {
            return Ok(AppliedMembershipsPauses {
                paused: current.paused,
                resume_resets: current.resume_resets,
                changed: false,
                resumed_any: false,
            });
        }
        let mut newly_resumed = Vec::with_capacity(resumed_ids.len());
        for org_id in resumed_ids {
            match next_resume_nonce() {
                Ok(nonce) => {
                    current.resume_resets.insert(org_id.clone(), nonce.clone());
                    newly_resumed.push((org_id, nonce));
                }
                Err(err) => {
                    let msg = err.to_string();
                    nonce_err = Some(err);
                    return Err(RepoError::InvalidInput(msg));
                }
            }
        }
        for org_id in &newly_paused {
            let _ = current.resume_resets.remove(org_id);
        }
        write_org_sync_pause_change(tx, &next_paused, &newly_paused, &newly_resumed)?;
        Ok(AppliedMembershipsPauses {
            paused: next_paused,
            resume_resets: current.resume_resets,
            changed: true,
            resumed_any: !newly_resumed.is_empty(),
        })
    });
    match res {
        Ok(applied) => Ok(applied),
        Err(repo_err) => Err(nonce_err.unwrap_or_else(|| SyncError::from(repo_err))),
    }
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
        let Ok(sync_client) = self.build_step_sync_client(&mut http, &clock) else {
            return;
        };
        let mut admin = AdminHttpClient::from_sync_client(sync_client);
        let Ok(list) = list_organization_memberships(&mut admin) else {
            return;
        };
        let mut storage = HostStoragePort::new(host);
        let Ok(applied_pauses) =
            reconcile_membership_pauses_in_storage(&mut storage, &list.memberships, || {
                let mut rand_bytes = [0_u8; 16];
                host.fill_random(&mut rand_bytes).map_err(SyncError::Port)?;
                Ok(format!("resume-{}", hex_lower(&rand_bytes)))
            })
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
            reconcile_membership_pauses_in_storage(&mut storage, &list.memberships, || {
                let mut rand_bytes = [0_u8; 16];
                host.fill_random(&mut rand_bytes).map_err(SyncError::Port)?;
                Ok(format!("resume-{}", hex_lower(&rand_bytes)))
            })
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
            self.engine
                .load_organization_pauses(applied_pauses.paused, applied_pauses.resume_resets);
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

    use super::parse_memberships_list_from_payload;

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
