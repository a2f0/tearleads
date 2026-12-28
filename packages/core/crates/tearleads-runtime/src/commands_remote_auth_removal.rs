//! Device removal with inline personal-organization key rotation and
//! timeout/offline settlement for `remoteAuthWorkflow`.

use std::cell::Cell;
use std::fmt;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, PortError};
use tearleads_client::repos::org_read_model::find_personal_organization_id;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::auth::device_management::remove_user_device;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident;

use crate::commands_remote_auth_devices::install_zeroized_user_epochs;
use crate::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedDeviceActor};
use crate::commands_remote_auth_scratch::AuthRuntimeScratch;
use crate::commands_remote_org_admission::{
    FlushPersonalOrgRotationSpec, exec_flush_personal_org_rotation,
};
use crate::commands_remote_rotation_marker::clean_up_unfinished_run;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_operations::incident_operation;
use crate::remote_secrets::encode_step_limit_result;
use crate::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, TapeWorkflowOpState, http_request_digest,
    is_mutating_http_request,
};
use crate::step_http_port::{StepHttpPort, lacks_an_answer};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_stored_device::DeviceChangeSigner;

/// Maximum time a committed `RemoveDevice` waits for inline personal-org
/// rotation before returning `personalOrgRotated: false` and deferring retry
/// to [`crate::personal_org_rotation_retry::PersonalOrgRotationRetry`].
pub(crate) const REMOVAL_ROTATION_TIMEOUT_MS: u64 = 10_000;

/// What it takes to repeat a personal-org rotation without the page.
#[derive(Clone)]
pub(crate) struct OpenPersonalOrgRotation {
    pub(crate) user_id: String,
    pub(crate) organization_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) actor: OwnedDeviceActor,
}

impl fmt::Debug for OpenPersonalOrgRotation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OpenPersonalOrgRotation")
            .field("user_id", &self.user_id)
            .field("organization_id", &self.organization_id)
            .finish_non_exhaustive()
    }
}

/// How the inline personal-org rotation of `RemoveDevice` ended.
#[derive(Debug, Default)]
pub(crate) enum RemovalRotationOutcome {
    /// No inline personal-org rotation ran (not a removal or self-removal).
    #[default]
    Unchanged,
    /// Removal committed without a known personal organization id; run local check when known.
    NeedsLocalCheck,
    /// Inline personal-org rotation completed (rotated or confirmed current).
    Settled {
        user_id: String,
        organization_id: String,
        key_epoch_count: usize,
    },
    /// Inline personal-org rotation hit a permanent/security refusal.
    Refused,
    /// Inline personal-org rotation failed at `now_ms` for a reason that can pass.
    Open {
        rotation: Box<OpenPersonalOrgRotation>,
        now_ms: u64,
    },
}

/// Whether a failed personal-org rotation during device removal may be retried
/// automatically while the session lasts. Fails closed on security, integrity,
/// and non-conflict 4xx client refusals.
pub(crate) fn is_retryable_rotation_error(err: &SyncError) -> bool {
    if crate::cmd_errors::is_deferrable_sync_err(err)
        || tearleads_engine::sync::mutations::is_retryable_stage_conflict(err)
    {
        return true;
    }
    match err {
        SyncError::Port(PortError::Network(_))
        | SyncError::PreparationExhausted(_)
        | SyncError::RecipientBehind { .. } => true,
        SyncError::HttpStatus(http) => match http.status {
            401 | 408 | 409 | 500..=599 => true,
            429 => !http
                .code
                .as_deref()
                .is_some_and(|c| c.starts_with("two_factor_")),
            _ => false,
        },
        _ => false,
    }
}

fn push_unique_slices(dst: &mut Vec<&'static str>, extra: Vec<&'static str>) {
    for slice in extra {
        if !dst.contains(&slice) {
            dst.push(slice);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_inline_personal_org_rotation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    admin: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    mut executor: Option<&mut DefaultSyncLaneExecutor>,
    auth_scratch: &mut AuthRuntimeScratch,
    rot_spec: &FlushPersonalOrgRotationSpec,
    api_origin: &str,
    key_epoch_count: usize,
    now_ms: u64,
    now_iso: &str,
    slices: &mut Vec<&'static str>,
) -> Result<bool, SyncError> {
    match exec_flush_personal_org_rotation(
        storage,
        admin,
        rng,
        held,
        executor.as_deref_mut(),
        rot_spec,
        now_ms,
        now_iso,
    ) {
        Ok((rot_data, rot_slices)) => {
            push_unique_slices(slices, rot_slices);
            auth_scratch.personal_org_rotation = RemovalRotationOutcome::Settled {
                user_id: rot_spec.user_id.clone(),
                organization_id: rot_spec.organization_id.clone(),
                key_epoch_count,
            };
            Ok(rot_data.get("status").and_then(Value::as_str) == Some("rotated"))
        }
        Err(err) if lacks_an_answer(&err) => Err(err),
        Err(err) => {
            // An earlier group (e.g. Admins) may have committed before a later
            // step failed; evict cached projections so the executor never keeps
            // pre-rotation copies alongside newer checkpoints.
            if let Some(exec) = executor {
                exec.clear_prefetched_doc_caches();
            }
            push_unique_slices(slices, vec!["org-manager", "explorer"]);
            record_keying_security_incident(
                storage,
                Some(api_origin),
                incident_operation("flushPersonalOrgRotation"),
                "principal",
                None,
                None,
                &err,
                now_iso,
            );
            auth_scratch.personal_org_rotation = if is_retryable_rotation_error(&err) {
                RemovalRotationOutcome::Open {
                    rotation: Box::new(OpenPersonalOrgRotation {
                        user_id: rot_spec.user_id.clone(),
                        organization_id: rot_spec.organization_id.clone(),
                        root_signing_public_key: rot_spec.root_signing_public_key.clone(),
                        root_recovery_public_key: rot_spec.root_recovery_public_key.clone(),
                        actor: rot_spec.actor.clone(),
                    }),
                    now_ms,
                }
            } else {
                RemovalRotationOutcome::Refused
            };
            Ok(false)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_device_removal<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    admin: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    mut executor: Option<&mut DefaultSyncLaneExecutor>,
    auth_scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
    removal_committed: &Cell<bool>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let AuthWorkflowSpec::RemoveDevice(remove) = spec else {
        return Err(SyncError::Protocol(
            "unexpected auth workflow variant in device removal handler".to_owned(),
        ));
    };
    let crate::commands_remote_auth_parse::RemoveDeviceSpec {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        actor,
        target_device_id,
        organization_id,
    } = remove.as_ref();
    let crypto = &PureRustBulkCrypto;
    let api_origin = admin.api_origin().to_owned();
    let signer = DeviceChangeSigner::pick(storage, &api_origin, user_id, actor)?;
    let res = remove_user_device(
        storage,
        admin.as_sync_client_mut(),
        crypto,
        rng,
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        signer.actor(),
        target_device_id,
        now_iso,
    )?;
    let mut slices = vec!["runtime", "system-monitor"];
    let mut personal_org_rotated = false;
    if !res.removed_current_device {
        install_zeroized_user_epochs(
            executor.as_deref_mut(),
            user_id,
            &res.state_hash,
            &res.key_epoch_secrets,
        )?;
        let resolved_org_id = organization_id.clone().or_else(|| {
            find_personal_organization_id(storage, user_id)
                .ok()
                .flatten()
        });
        if let Some(org_id) = resolved_org_id {
            removal_committed.set(true);
            let rot_spec = FlushPersonalOrgRotationSpec {
                organization_id: org_id,
                user_id: user_id.clone(),
                root_signing_public_key: root_signing_public_key.clone(),
                root_recovery_public_key: root_recovery_public_key.clone(),
                actor: actor.clone(),
                explicit_current_key_epoch: None,
                include_all_members: false,
            };
            personal_org_rotated = run_inline_personal_org_rotation(
                storage,
                admin,
                rng,
                held,
                executor,
                auth_scratch,
                &rot_spec,
                &api_origin,
                res.key_epoch_secrets.len(),
                now_ms,
                now_iso,
                &mut slices,
            )?;
        } else {
            auth_scratch.personal_org_rotation = RemovalRotationOutcome::NeedsLocalCheck;
        }
    }
    Ok((
        json_obj! {
            "removedDeviceId": res.removed_device_id,
            "version": res.version,
            "keyEpoch": res.key_epoch,
            "stateHash": res.state_hash,
            "removedCurrentDevice": res.removed_current_device,
            "keyEpochCount": res.key_epoch_secrets.len(),
            "personalOrgRotated": personal_org_rotated,
        },
        slices,
    ))
}

impl WasmSyncRuntime {
    /// Deadline of an in-flight foreground `RemoveDevice` waiting on inline personal-org rotation.
    pub(crate) fn removal_rotation_deadline_ms(&self) -> Option<u64> {
        self.exclusive_tape_deadline_ms(|run| run.removal_rotation_deadline_ms)
    }

    /// Settles an already-committed foreground `RemoveDevice` whose inline
    /// personal-org rotation exceeded [`REMOVAL_ROTATION_TIMEOUT_MS`],
    /// returning `personalOrgRotated: false` and arming background retry.
    pub(crate) fn expire_stalled_removal_rotation<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        self.expire_exclusive_tape(
            host,
            |run| run.removal_rotation_deadline_ms,
            "personal organization rotation timed out",
            effects,
        )
    }

    /// Settles an already-committed foreground `RemoveDevice` when inline
    /// personal-org rotation reaches the workflow step limit, committing the
    /// removal with `personalOrgRotated: false` and arming background retry.
    pub(crate) fn settle_step_limit_removal<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: &mut TapeWorkflowOpState,
        next_request: &HttpRequest,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        st.run.removal_rotation_deadline_ms?;
        st.run.completed.push(RecordedHttpStep {
            request_digest: http_request_digest(next_request),
            mutating: is_mutating_http_request(next_request),
            response: Err(PortError::Network(
                "personal organization rotation reached step limit".to_owned(),
            )),
            answered_at_ms: host.now_ms(),
        });
        let RemoteStepOutcome::Finished {
            ok,
            payload,
            invalidate_slices,
        } = self.run_workflow_step(host, &mut st.run)
        else {
            return None;
        };
        st.run.precommit_replay.tell_of_removal(effects);
        Some(self.finish_tape_workflow(host, st, ok, payload, &invalidate_slices, effects))
    }

    /// Cleans up a workflow that exceeded the step limit and arms follow-up
    /// rotation if an uncommitted `RemoveDevice` may have reached the server.
    pub(crate) fn abort_tape_step_limit<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: &TapeWorkflowOpState,
        effects: &mut Vec<HostEffect>,
    ) -> Value {
        clean_up_unfinished_run(host, &st.run, effects);
        let committed = st
            .run
            .completed
            .iter()
            .any(RecordedHttpStep::server_may_have_committed);
        self.arm_unanswered_removal_rotation(host, &st.run.spec, committed, host.now_ms());
        encode_step_limit_result(
            st.run.spec.workflow_kind(),
            st.run.spec.operation_name(),
            st.workflow_id,
            &st.run.completed,
        )
    }

    /// Settles an already-committed foreground `RemoveDevice` when going
    /// offline so the removal stands and background retry resumes when online.
    pub(crate) fn settle_removals_for_offline<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) {
        self.settle_exclusive_tape_for_offline(
            host,
            |run| run.removal_rotation_deadline_ms,
            effects,
        );
    }
}
