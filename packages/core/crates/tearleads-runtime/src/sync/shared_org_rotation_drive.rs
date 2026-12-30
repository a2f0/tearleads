//! Runtime orchestration driving [`SharedOrgRotationRetry`] on [`WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::sync::http_slots::BackgroundPass;
use tearleads_core::canonical::StringSet;
use tearleads_engine::auth::pinned_root_keys;
use tearleads_engine::sync::SyncError;

use super::{
    GroupKeyRefusalRecord, MAX_SHARED_KEY_LOOK_RUNS, SharedOrgRotationEffects,
    SharedOrgRotationEvent, SharedOrgRotationOutcome,
};
use crate::auth::commands_remote_auth_parse::OwnedDeviceActor;
use crate::auth::enrollment_retry::EnrollmentRetry;
use crate::auth::session_renewal::started_workflow_id;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::commands_remote_org_admission::FlushPersonalOrgRotationSpec;
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::remote::remote_tape::{RemoteTapeSpec, RemoteWorkflowOpState};
use crate::session_state::InstalledBlobEncryption;
use crate::sync::sync_http_slots::BusySlot;
use crate::sync::sync_runtime::WasmSyncRuntime;

fn parse_refusals(organization_id: &str, data: &Value) -> Vec<GroupKeyRefusalRecord> {
    let Some(entries) = data.get("refusals").and_then(Value::as_array) else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| {
            let group_id = entry
                .get("groupId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?;
            let user_id = entry
                .get("userId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let reason = entry
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Some(GroupKeyRefusalRecord {
                organization_id: organization_id.to_owned(),
                group_id: group_id.to_owned(),
                user_id,
                reason,
            })
        })
        .collect()
}

fn classify_shared_outcome(organization_id: &str, result: &Value) -> SharedOrgRotationOutcome {
    if result.get("ok").and_then(Value::as_bool) != Some(true) {
        return SharedOrgRotationOutcome::Failed;
    }
    let Some(data) = result.get("data") else {
        return SharedOrgRotationOutcome::Skipped;
    };
    match data.get("status").and_then(Value::as_str) {
        Some("continue") => SharedOrgRotationOutcome::Continue,
        Some("refused" | "idle") => SharedOrgRotationOutcome::Checked {
            refusals: parse_refusals(organization_id, data),
        },
        Some("rotated" | "none") => SharedOrgRotationOutcome::Checked {
            refusals: Vec::new(),
        },
        _ => SharedOrgRotationOutcome::Skipped,
    }
}

fn push_refusal_invalidation(effects: &mut Vec<HostEffect>, fx: &SharedOrgRotationEffects) {
    if fx.refusals_changed {
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["system-monitor".to_owned()],
        });
    }
}

fn shared_rotation_lane_key(organization_id: &str) -> String {
    format!("shared_key_rotation:{organization_id}")
}

fn shared_failure_message(result: &Value) -> String {
    result
        .get("error")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map_or_else(
            || "shared organization key look failed".to_owned(),
            str::to_owned,
        )
}

enum SharedSignerLookup {
    Ready {
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
    },
    /// Enrollment or storage lock is transient; keep the org due without consuming it.
    Defer,
    /// No enrolled device or pinned root keys for this session; skip until state changes.
    Unavailable,
}

impl WasmSyncRuntime {
    /// Whether sync has nothing queued or in flight that a shared-org look would hold up.
    pub(crate) fn is_shared_rotation_quiet(&self, now_ms: u64) -> bool {
        self.admits_background(BackgroundPass::Other, None, now_ms)
            && !self.driver.is_http_in_flight()
            && self.collect_pending_sync_pairs(false).is_empty()
            && self.collect_pending_sync_pairs(true).is_empty()
            && !self.root_listing_refresh.is_refresh_in_progress()
            && !self.memberships.refresh_pending
            && !self.org_read_model_syncs.has_due(now_ms)
    }

    pub(crate) fn apply_shared_org_rotation_event(
        &mut self,
        event: SharedOrgRotationEvent,
        effects: Option<&mut Vec<HostEffect>>,
    ) -> SharedOrgRotationEffects {
        let fx = self.shared_org_rotation.apply(event);
        for org_id in &fx.cleared_orgs {
            self.engine
                .clear_lane_failure(&shared_rotation_lane_key(org_id));
        }
        if let Some(workflow_id) = fx.drop_workflow_id
            && self.drop_remote_workflow(workflow_id)
        {
            self.dropped_http_pump = crate::sync::sync_background::DroppedHttpPump::Needed;
        }
        if let Some(effects) = effects {
            push_refusal_invalidation(effects, &fx);
        }
        fx
    }

    /// Reconciles followed non-paused organizations for shared-org key rotation.
    /// Returns whether the active refusal list changed.
    pub(crate) fn sync_shared_org_rotation_memberships(
        &mut self,
        now_ms: u64,
        paused_orgs: &StringSet,
    ) -> bool {
        let Some(user_id) = self.engine.session().map(|s| s.user_id.clone()) else {
            return false;
        };
        let active_org_ids = self
            .memberships
            .applied
            .iter()
            .filter(|m| !m.sync_paused && !paused_orgs.contains(&m.organization_id))
            .map(|m| m.organization_id.clone())
            .collect();
        self.apply_shared_org_rotation_event(
            SharedOrgRotationEvent::MembershipsUpdated {
                user_id,
                active_org_ids,
                now_ms,
            },
            None,
        )
        .refusals_changed
    }

    pub(crate) fn note_shared_org_rotation_wanted(
        &mut self,
        organization_id: Option<String>,
        now_ms: u64,
    ) {
        let _ = self.apply_shared_org_rotation_event(
            SharedOrgRotationEvent::CheckWanted {
                organization_id,
                now_ms,
            },
            None,
        );
    }

    fn resolve_shared_rotation_signer<H: EngineHostCallbacks>(
        &self,
        host: &H,
        user_id: &str,
    ) -> SharedSignerLookup {
        if self.executor.is_none() {
            return SharedSignerLookup::Defer;
        }
        let api_origin = self.engine.config().api_origin.clone();
        let mut storage = HostStoragePort::new(host);
        match get_user_device_enrollment(&mut storage, &api_origin, user_id) {
            Ok(Some(row)) if row.status == DeviceEnrollmentStatus::Enrolled => {}
            Err(err) if crate::cmd_errors::is_deferrable_repo_err(&err) => {
                return SharedSignerLookup::Defer;
            }
            Ok(_) if !matches!(self.enrollment_retry, EnrollmentRetry::Idle) => {
                return SharedSignerLookup::Defer;
            }
            Ok(_) | Err(_) => return SharedSignerLookup::Unavailable,
        }
        match pinned_root_keys(&mut storage, &api_origin, user_id) {
            Ok((root_signing_public_key, root_recovery_public_key)) => SharedSignerLookup::Ready {
                root_signing_public_key,
                root_recovery_public_key,
            },
            Err(err) if crate::cmd_errors::is_deferrable_sync_err(&err) => {
                SharedSignerLookup::Defer
            }
            Err(_) => SharedSignerLookup::Unavailable,
        }
    }

    /// Starts a continuing or quiet-wait-overdue shared-org look from `pump_effects`.
    pub(crate) fn try_start_due_shared_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        self.try_start_shared_org_rotation(host, now_ms, false, effects);
    }

    /// Starts a due shared-org look once background sync is quiet.
    pub(crate) fn try_start_quiet_shared_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if self.is_shared_rotation_quiet(now_ms) {
            self.try_start_shared_org_rotation(host, now_ms, true, effects);
        }
    }

    fn try_start_shared_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        quiet: bool,
        effects: &mut Vec<HostEffect>,
    ) {
        if !self.is_realtime_acknowledged() {
            return;
        }
        let Some(user_id) = self.engine.session().map(|s| s.user_id.clone()) else {
            return;
        };
        let max_orgs = self.shared_org_rotation.followed_org_count();
        for _ in 0..max_orgs {
            let Some(organization_id) = self
                .shared_org_rotation
                .next_due_org(&user_id, quiet, now_ms)
            else {
                return;
            };
            let on_busy = if quiet {
                BusySlot::Defer
            } else {
                BusySlot::Drain
            };
            if !self.start_shared_org_rotation_for_org(
                host,
                &user_id,
                organization_id,
                now_ms,
                on_busy,
                effects,
            ) {
                return;
            }
        }
    }

    /// Runs one due shared-org look. Returns `true` when it settled synchronously
    /// so the caller may advance to the next due organization in the same pump.
    fn start_shared_org_rotation_for_org<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        user_id: &str,
        organization_id: String,
        now_ms: u64,
        on_busy: BusySlot,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        let (root_signing_public_key, root_recovery_public_key) =
            match self.resolve_shared_rotation_signer(host, user_id) {
                SharedSignerLookup::Ready {
                    root_signing_public_key,
                    root_recovery_public_key,
                } => (root_signing_public_key, root_recovery_public_key),
                SharedSignerLookup::Defer => return false,
                SharedSignerLookup::Unavailable => {
                    self.record_synchronous_shared_outcome(
                        user_id,
                        &organization_id,
                        SharedOrgRotationOutcome::Skipped,
                        None,
                        now_ms,
                        effects,
                    );
                    return true;
                }
            };
        let spec =
            OrgWorkflowSpec::FlushPersonalOrgRotation(Box::new(FlushPersonalOrgRotationSpec {
                organization_id: organization_id.clone(),
                user_id: user_id.to_owned(),
                root_signing_public_key,
                root_recovery_public_key,
                actor: OwnedDeviceActor::EnrolledDevice,
                explicit_current_key_epoch: None,
                include_all_members: true,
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
            let _ = self.apply_shared_org_rotation_event(
                SharedOrgRotationEvent::Started {
                    user_id: user_id.to_owned(),
                    organization_id,
                    workflow_id,
                },
                Some(effects),
            );
            return false;
        }
        let (outcome, error_msg) = match finished.as_ref() {
            Some(res) => {
                let outcome = classify_shared_outcome(&organization_id, res);
                let msg = matches!(outcome, SharedOrgRotationOutcome::Failed)
                    .then(|| shared_failure_message(res));
                (outcome, msg)
            }
            None => (
                SharedOrgRotationOutcome::Failed,
                Some("shared organization key look failed".to_owned()),
            ),
        };
        self.record_synchronous_shared_outcome(
            user_id,
            &organization_id,
            outcome,
            error_msg.as_deref(),
            now_ms,
            effects,
        );
        true
    }

    fn record_synchronous_shared_outcome(
        &mut self,
        user_id: &str,
        organization_id: &str,
        outcome: SharedOrgRotationOutcome,
        error_msg: Option<&str>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let _ = self.apply_shared_org_rotation_event(
            SharedOrgRotationEvent::Started {
                user_id: user_id.to_owned(),
                organization_id: organization_id.to_owned(),
                workflow_id: 0,
            },
            Some(effects),
        );
        self.record_shared_rotation_completion(
            user_id.to_owned(),
            organization_id,
            outcome,
            error_msg,
            now_ms,
            effects,
        );
    }

    fn record_shared_rotation_completion(
        &mut self,
        user_id: String,
        organization_id: &str,
        outcome: SharedOrgRotationOutcome,
        error_msg: Option<&str>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let is_checked = matches!(outcome, SharedOrgRotationOutcome::Checked { .. });
        let is_failed = matches!(outcome, SharedOrgRotationOutcome::Failed);
        let fx = self.apply_shared_org_rotation_event(
            SharedOrgRotationEvent::Finished {
                user_id,
                organization_id: organization_id.to_owned(),
                outcome,
                now_ms,
            },
            Some(effects),
        );
        let lane_key = shared_rotation_lane_key(organization_id);
        if is_checked {
            self.engine.clear_lane_failure(&lane_key);
        } else if is_failed {
            let err = SyncError::Protocol(
                error_msg
                    .unwrap_or("shared organization key look failed")
                    .to_owned(),
            );
            self.engine.record_lane_failure(&lane_key, &err);
        } else if fx.cap_reached {
            let err = SyncError::Protocol(format!(
                "shared organization {organization_id} key look exceeded {MAX_SHARED_KEY_LOOK_RUNS} runs"
            ));
            self.engine.record_lane_failure(&lane_key, &err);
        }
    }

    pub(crate) fn deliver_shared_org_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let result = self.deliver_remote_workflow(host, blob_encryption, op, response, effects)?;
        self.finish_shared_org_rotation_result(&result, host.now_ms(), effects);
        Some(result)
    }

    pub(crate) fn finish_shared_org_rotation_result_pub(
        &mut self,
        result: &Value,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        self.finish_shared_org_rotation_result(result, now_ms, effects);
    }

    fn finish_shared_org_rotation_result(
        &mut self,
        result: &Value,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let Some((user_id, organization_id)) = self
            .shared_org_rotation
            .in_flight_target()
            .map(|(u, o)| (u.to_owned(), o.to_owned()))
        else {
            return;
        };
        let outcome = classify_shared_outcome(&organization_id, result);
        let error_msg = matches!(outcome, SharedOrgRotationOutcome::Failed)
            .then(|| shared_failure_message(result));
        self.record_shared_rotation_completion(
            user_id,
            &organization_id,
            outcome,
            error_msg.as_deref(),
            now_ms,
            effects,
        );
    }

    /// Drops any in-flight shared-org rotation workflow and clears followed orgs and refusals.
    pub(crate) fn end_shared_org_rotation(&mut self) -> bool {
        self.apply_shared_org_rotation_event(SharedOrgRotationEvent::Ended, None)
            .refusals_changed
    }
}

#[cfg(test)]
#[path = "tests_shared_org_rotation_runtime.rs"]
pub(super) mod runtime_tests;

#[cfg(test)]
#[path = "tests_shared_org_rotation_triggers.rs"]
mod trigger_tests;

#[cfg(test)]
#[path = "tests_key_epoch_look_replay.rs"]
mod key_epoch_look_replay_tests;
