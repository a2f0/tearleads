//! Runtime orchestration driving [`PersonalOrgRotationRetry`] on [`WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_pending_personal_org_rotation, get_user_device_enrollment,
};
use tearleads_client::repos::org_read_model::find_personal_organization_id;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::auth::pinned_root_keys;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::realtime::RealtimeConnectionState;

use super::{
    LocalCheckState, MAX_QUIET_WAIT_MS, PersonalOrgRotationEvent, RotationPhase,
    classify_rotation_failure, classify_rotation_http,
};
use crate::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedDeviceActor};
use crate::commands_remote_auth_removal::OpenPersonalOrgRotation;
use crate::commands_remote_org_admission::FlushPersonalOrgRotationSpec;
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote_tape::{RemoteTapeSpec, RemoteWorkflowOpState};
use crate::session_renewal::{RenewalFailure, started_workflow_id};
use crate::session_state::InstalledBlobEncryption;
use crate::sync_http_slots::BusySlot;
use crate::sync_runtime::WasmSyncRuntime;

fn read_enrolled_epoch_count<H: EngineHostCallbacks>(
    host: &H,
    api_origin: &str,
    user_id: &str,
) -> Result<Option<usize>, RepoError> {
    let mut storage = HostStoragePort::new(host);
    let Some(row) = get_user_device_enrollment(&mut storage, api_origin, user_id)? else {
        return Ok(None);
    };
    if row.status != DeviceEnrollmentStatus::Enrolled {
        return Ok(None);
    }
    Ok(decode_key_epoch_secrets(&row.key_epoch_secrets)
        .ok()
        .map(|s| s.len()))
}

impl WasmSyncRuntime {
    pub(crate) const fn is_realtime_acknowledged(&self) -> bool {
        matches!(
            self.engine.realtime().connection_state(),
            RealtimeConnectionState::Acknowledged { .. }
        )
    }

    fn resolve_personal_organization_id<H: EngineHostCallbacks>(
        &self,
        host: &H,
        user_id: &str,
    ) -> Result<Option<String>, ()> {
        if let Some(org_id) = self
            .memberships
            .applied
            .iter()
            .find(|m| m.is_personal_organization_owner)
            .map(|m| m.organization_id.clone())
        {
            return Ok(Some(org_id));
        }
        if let Some((_, org_id, _)) = self
            .session_root_binding
            .as_ref()
            .filter(|(uid, _, _)| uid == user_id)
        {
            return Ok(Some(org_id.clone()));
        }
        let mut storage = HostStoragePort::new(host);
        match find_personal_organization_id(&mut storage, user_id) {
            Ok(org_id) => Ok(org_id),
            Err(RepoError::Storage(PortError::Busy(_))) => Err(()),
            Err(_) => Ok(None),
        }
    }

    /// Arms background follow-up when `RemoveDevice` failed or was cancelled
    /// after `PUT /auth/device-state` may have reached the server.
    pub(crate) fn arm_unanswered_removal_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        spec: &RemoteTapeSpec,
        may_have_committed: bool,
        now_ms: u64,
    ) {
        let RemoteTapeSpec::AuthWorkflow(auth) = spec else {
            return;
        };
        let AuthWorkflowSpec::RemoveDevice(remove) = &**auth else {
            return;
        };
        let crate::commands_remote_auth_parse::RemoveDeviceSpec {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            organization_id,
            ..
        } = remove.as_ref();
        if !may_have_committed {
            return;
        }
        self.note_shared_org_rotation_wanted(None, now_ms);
        let Some(org_id) = organization_id.clone().or_else(|| {
            self.resolve_personal_organization_id(host, user_id)
                .ok()
                .flatten()
        }) else {
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::LocalCheckWanted);
            return;
        };
        self.personal_org_rotation
            .apply(PersonalOrgRotationEvent::UnansweredRemoval {
                target: Box::new(OpenPersonalOrgRotation {
                    user_id: user_id.clone(),
                    organization_id: org_id,
                    root_signing_public_key: root_signing_public_key.clone(),
                    root_recovery_public_key: root_recovery_public_key.clone(),
                    actor: actor.clone(),
                }),
                now_ms,
            });
    }

    /// Returns the local personal-org rotation target if SQLite shows a pending
    /// rotation marker or an unchecked key epoch > 1 for the active enrolled user,
    /// along with whether a durable rotation marker makes the check urgent.
    /// Returns `Ok(None)` when there is nothing to do, or `Err(())` on transient
    /// storage busy.
    fn resolve_local_rotation_target<H: EngineHostCallbacks>(
        &self,
        host: &H,
        user_id: &str,
    ) -> Result<Option<(Box<OpenPersonalOrgRotation>, bool)>, ()> {
        let Some(organization_id) = self.resolve_personal_organization_id(host, user_id)? else {
            return Ok(None);
        };
        let api_origin = self.engine.config().api_origin.clone();
        let mut storage = HostStoragePort::new(host);
        let enrollment = match get_user_device_enrollment(&mut storage, &api_origin, user_id) {
            Ok(Some(row)) if row.status == DeviceEnrollmentStatus::Enrolled => row,
            Err(RepoError::Storage(PortError::Busy(_))) => return Err(()),
            Ok(_) | Err(_) => return Ok(None),
        };
        let rotation_marked =
            match get_pending_personal_org_rotation(&mut storage, &api_origin, user_id) {
                Ok(marker) => marker.is_some(),
                Err(RepoError::Storage(PortError::Busy(_))) => return Err(()),
                Err(_) => false,
            };
        let key_epoch_count =
            decode_key_epoch_secrets(&enrollment.key_epoch_secrets).map_or(0, |s| s.len());
        let already_checked = self
            .personal_org_rotation
            .last_checked
            .as_ref()
            .is_some_and(|(uid, org, count)| {
                uid == user_id && org == &organization_id && *count == key_epoch_count
            });
        if !rotation_marked && (key_epoch_count <= 1 || already_checked) {
            return Ok(None);
        }
        let (root_signing_public_key, root_recovery_public_key) =
            match pinned_root_keys(&mut storage, &api_origin, user_id) {
                Ok(keys) => keys,
                Err(
                    SyncError::Repo(RepoError::Storage(PortError::Busy(_)))
                    | SyncError::Port(PortError::Busy(_)),
                ) => return Err(()),
                Err(_) => return Ok(None),
            };
        Ok(Some((
            Box::new(OpenPersonalOrgRotation {
                user_id: user_id.to_owned(),
                organization_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor: OwnedDeviceActor::EnrolledDevice,
            }),
            rotation_marked,
        )))
    }

    /// Starts a due personal-org rotation retry (or overdue quiet-wait check)
    /// from [`WasmSyncRuntime::pump_effects`].
    pub(crate) fn try_start_due_personal_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let Some(session_user_id) = self.engine.session().map(|s| s.user_id.clone()) else {
            return;
        };
        match &self.personal_org_rotation.phase {
            RotationPhase::Waiting { target, at_ms, .. } => {
                if *at_ms > now_ms || target.user_id != session_user_id {
                    return;
                }
                let target = target.clone();
                self.start_personal_org_rotation_workflow(
                    host,
                    target,
                    now_ms,
                    BusySlot::Drain,
                    effects,
                );
            }
            RotationPhase::Idle { local_check } if self.is_realtime_acknowledged() => {
                match *local_check {
                    LocalCheckState::Pending => {
                        match self.resolve_local_rotation_target(host, &session_user_id) {
                            Ok(Some((target, true))) => {
                                if !self.start_personal_org_rotation_workflow(
                                    host,
                                    target,
                                    now_ms,
                                    BusySlot::Defer,
                                    effects,
                                ) {
                                    self.personal_org_rotation.apply(
                                        PersonalOrgRotationEvent::StampLocalCheck { now_ms },
                                    );
                                }
                            }
                            Ok(Some((_, false))) => {
                                self.personal_org_rotation
                                    .apply(PersonalOrgRotationEvent::StampLocalCheck { now_ms });
                            }
                            Ok(None) => {
                                self.personal_org_rotation
                                    .apply(PersonalOrgRotationEvent::Skipped);
                            }
                            Err(()) => {}
                        }
                    }
                    LocalCheckState::WaitingQuiet { due_since }
                        if now_ms >= due_since.saturating_add(MAX_QUIET_WAIT_MS) =>
                    {
                        self.try_start_local_personal_org_rotation_inner(
                            host,
                            now_ms,
                            BusySlot::Drain,
                            effects,
                        );
                    }
                    _ => {}
                }
            }
            RotationPhase::Idle { .. } | RotationPhase::Sending { .. } => {}
        }
    }

    /// Runs the local-SQLite stale-key check once background sync is quiet.
    pub(crate) fn try_start_local_personal_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        self.try_start_local_personal_org_rotation_inner(host, now_ms, BusySlot::Defer, effects);
    }

    fn try_start_local_personal_org_rotation_inner<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        on_busy: BusySlot,
        effects: &mut Vec<HostEffect>,
    ) {
        if !self.is_realtime_acknowledged()
            || !matches!(
                self.personal_org_rotation.phase,
                RotationPhase::Idle {
                    local_check: LocalCheckState::Pending | LocalCheckState::WaitingQuiet { .. }
                }
            )
        {
            return;
        }
        let Some(user_id) = self.engine.session().map(|s| s.user_id.clone()) else {
            return;
        };
        let target = match self.resolve_local_rotation_target(host, &user_id) {
            Ok(Some((target, _))) => target,
            Ok(None) => {
                self.personal_org_rotation
                    .apply(PersonalOrgRotationEvent::Skipped);
                return;
            }
            Err(()) => return,
        };
        let _ = self.start_personal_org_rotation_workflow(host, target, now_ms, on_busy, effects);
    }

    fn start_personal_org_rotation_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        target: Box<OpenPersonalOrgRotation>,
        now_ms: u64,
        on_busy: BusySlot,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        let spec =
            OrgWorkflowSpec::FlushPersonalOrgRotation(Box::new(FlushPersonalOrgRotationSpec {
                organization_id: target.organization_id.clone(),
                user_id: target.user_id.clone(),
                root_signing_public_key: target.root_signing_public_key.clone(),
                root_recovery_public_key: target.root_recovery_public_key.clone(),
                actor: target.actor.clone(),
                explicit_current_key_epoch: None,
                include_all_members: false,
            }));
        let policy = spec.operation().policy();
        let Some((start_effects, finished)) = self.start_background_exclusive_tape(
            host,
            RemoteTapeSpec::OrgWorkflow(Box::new(spec)),
            policy,
            now_ms,
            on_busy,
        ) else {
            return false;
        };
        let started = started_workflow_id(&start_effects).filter(|_| finished.is_none());
        effects.extend(start_effects);
        if let Some(workflow_id) = started {
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Started {
                    target,
                    workflow_id,
                });
        } else if let Some(result) = finished {
            // Seed `Sending` transiently so `finish_personal_org_rotation_result` transitions cleanly.
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Started {
                    target,
                    workflow_id: 0,
                });
            self.finish_personal_org_rotation_result(host, &result, None, now_ms);
        } else {
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Started {
                    target,
                    workflow_id: 0,
                });
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Failed {
                    failure: RenewalFailure::Unclear,
                    now_ms,
                });
        }
        true
    }

    pub(crate) fn deliver_personal_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let http_failure = classify_rotation_http(&response);
        let Some(result) =
            self.deliver_remote_workflow(host, blob_encryption, op, response, effects)
        else {
            return;
        };
        self.finish_personal_org_rotation_result(host, &result, http_failure, host.now_ms());
    }

    fn finish_personal_org_rotation_result<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        result: &Value,
        http_failure: Option<RenewalFailure>,
        now_ms: u64,
    ) {
        let ok = result.get("ok").and_then(Value::as_bool) == Some(true);
        let status = result
            .get("data")
            .and_then(|d| d.get("status"))
            .and_then(Value::as_str);
        if ok && status == Some("unanswered") {
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Failed {
                    failure: RenewalFailure::Temporary,
                    now_ms,
                });
            return;
        }
        if ok {
            let (user_id, organization_id) = match &self.personal_org_rotation.phase {
                RotationPhase::Sending { target, .. } => {
                    (target.user_id.clone(), target.organization_id.clone())
                }
                _ => return,
            };
            let api_origin = self.engine.config().api_origin.clone();
            let key_epoch_count = read_enrolled_epoch_count(host, &api_origin, &user_id)
                .ok()
                .flatten();
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::Finished {
                    user_id,
                    organization_id,
                    key_epoch_count,
                });
            return;
        }
        let failure = classify_rotation_failure(http_failure, result);
        self.personal_org_rotation
            .apply(PersonalOrgRotationEvent::Failed { failure, now_ms });
    }

    /// Drops any in-flight background personal-org rotation workflow and resets retry state.
    pub(crate) fn end_personal_org_rotation(&mut self) {
        if let Some(workflow_id) = self.personal_org_rotation.in_flight_workflow_id() {
            self.driver.drop_remote_workflow(workflow_id);
        }
        self.personal_org_rotation
            .apply(PersonalOrgRotationEvent::Ended);
    }
}

#[cfg(test)]
#[path = "tests_personal_org_rotation_runtime.rs"]
mod runtime_tests;

#[cfg(test)]
#[path = "tests_personal_org_rotation_guards.rs"]
mod guard_tests;
