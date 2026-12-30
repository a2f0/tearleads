//! Durable pre-request state that must outlive a yielding tape step's rollback.
//!
//! A tape step undoes its SQLite writes when it sends a request, so that the
//! next pass can replay cleanly. Certain handoff rows have to outlive that:
//! - A key-rotation marker (`RemoveDevice`), so an app that closes before the
//!   answer arrives still rotates the user's groups.
//! - An organization provisioning attempt (`ProvisionOrganization`), so an app
//!   that closes while `POST /organizations` is in flight replays the same
//!   signed request instead of creating a second organization.
//! - A pending device enrollment (`Login` / `EnrollDevice` / `RecoverWithSeedPhrase`),
//!   so an app that closes while `PUT /auth/device-state` is in flight reuses
//!   the stored keys instead of enrolling a second device, while a clear `4xx`
//!   server refusal erases those pending keys.
//! - The signed request of a group change (`GroupCommit`), so an app that closes
//!   before the answer arrives can send the same request again, while a clear
//!   refusal by the server takes it away.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpMethod, HttpRequest, StoragePort};
use tearleads_client::repos::principal_policy::{
    PrincipalMutationJournalRow, claim_principal_mutation_journal,
    clear_principal_mutation_journal, get_principal_mutation_journal,
};
use tearleads_client::repos::{device_enrollments as enroll_repo, org_ops};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{
    is_initial_refusal_status, principal_mutation_journal_scope_id,
};
use tearleads_engine::auth::unanswered_rotation::{UnansweredRotation, settle_unanswered_rotation};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::auth::commands_remote_enrollment_precommit as enroll_precommit;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::commands_remote_org_admission::{
    FlushPersonalOrgRotationSpec, exec_flush_personal_org_rotation,
};
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::remote::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec, TapeRun, encode_sync_error_payload,
    is_mutating_http_request, push_invalidation_effect, run_in_commit_savepoint,
};
use crate::sync::sync_effects::StepHttpPort;

/// Snapshot of `organization_provisioning_attempts` from before this tape run
/// first pre-committed a row ahead of `POST /organizations`, paired with the
/// latest pre-committed row key so subsequent replay passes inside the workflow
/// savepoint start from the exact pre-workflow table state.
pub(crate) struct OrgAttemptReplayState {
    user_id: String,
    last_replaced_organization_id: String,
    prior: Option<org_ops::OrganizationProvisioningAttempt>,
}

/// Restores `organization_provisioning_attempts` inside a tape-replay savepoint
/// to the state that existed before this tape run pre-committed any attempt row.
pub(crate) fn restore_org_attempt_for_replay<S: StoragePort + ?Sized>(
    tx: &mut S,
    replay: &OrgAttemptReplayState,
) -> Result<(), SyncError> {
    let _ = org_ops::delete_org_provisioning_attempt(
        tx,
        &replay.last_replaced_organization_id,
        &replay.user_id,
        None,
    )?;
    if let Some(prior) = &replay.prior {
        let _ = org_ops::upsert_org_provisioning_attempt(tx, prior)?;
    }
    Ok(())
}

/// The saved group change that this tape run has kept, and the step that sends it.
pub(crate) struct KeptGroupChange {
    row: PrincipalMutationJournalRow,
    step_index: usize,
}

/// A fresh pending-rotation marker written by this `RemoveDevice` run, cleared if
/// every mutating step receives a clear 4xx refusal.
pub(crate) struct KeptRotationMarker {
    api_origin: String,
    user_id: String,
    target_key_epoch: i64,
    step_index: usize,
}

/// Pre-workflow snapshots held on [`crate::remote::remote_tape::TapeRun`] so tape
/// replays observe the exact pre-workflow SQLite rows and refused pre-commits
/// can be cleaned up cleanly.
#[derive(Default)]
pub(crate) struct TapePrecommitReplay {
    pub(crate) org_attempt: Option<Box<OrgAttemptReplayState>>,
    pub(crate) device_enrollment: Option<Box<enroll_precommit::DeviceEnrollmentReplayState>>,
    group_change: Option<Box<KeptGroupChange>>,
    rotation_marker: Option<Box<KeptRotationMarker>>,
    /// Whether the run found that the device that was stored here is removed.
    pub(crate) found_removal: bool,
}

impl TapePrecommitReplay {
    /// Has the page look again when a run ends that found a removal, whatever its result.
    pub(crate) fn tell_of_removal(&self, effects: &mut Vec<HostEffect>) {
        if self.found_removal {
            push_invalidation_effect(effects, &["runtime"]);
        }
    }
}

/// Restores all pre-committed tables inside a tape-replay savepoint to the
/// state that existed before this tape run first pre-committed any row.
pub(crate) fn restore_precommit_for_replay<S: StoragePort + ?Sized>(
    tx: &mut S,
    replay: &TapePrecommitReplay,
) -> Result<(), SyncError> {
    if let Some(org) = replay.org_attempt.as_deref() {
        restore_org_attempt_for_replay(tx, org)?;
    }
    if let Some(enrollment) = replay.device_enrollment.as_deref() {
        enroll_precommit::restore_enrollment_for_replay(tx, enrollment, replay.found_removal)?;
    }
    if let Some(kept) = replay.group_change.as_deref() {
        let _ = clear_principal_mutation_journal(tx, &kept.row)?;
    }
    Ok(())
}

/// Cleans up pre-committed candidate keys, or a kept group change, when a workflow
/// ends without succeeding and every mutating commit step received a clear refusal:
/// any `4xx` for the keys, and for a group change what
/// [`is_initial_refusal_status`] names. A removal that the workflow found stays.
pub(crate) fn cleanup_refused_precommit<S: StoragePort + ?Sized>(
    storage: &mut S,
    replay: &TapePrecommitReplay,
    completed: &[RecordedHttpStep],
) -> Result<bool, SyncError> {
    if let Some(kept) = replay.group_change.as_deref() {
        let is_refused = completed.len() > kept.step_index
            && completed.iter().filter(|step| step.mutating).all(|step| {
                matches!(&step.response, Ok(answer) if is_initial_refusal_status(answer.status))
            });
        return Ok(is_refused && clear_principal_mutation_journal(storage, &kept.row)?);
    }
    if let Some(kept) = replay.rotation_marker.as_deref() {
        let is_refused = completed.len() > kept.step_index
            && completed.iter().filter(|step| step.mutating).all(
                |step| matches!(&step.response, Ok(resp) if (400..500).contains(&resp.status)),
            );
        return Ok(is_refused
            && enroll_repo::clear_pending_personal_org_rotation(
                storage,
                &kept.api_origin,
                &kept.user_id,
                kept.target_key_epoch,
            )?);
    }
    let Some(enrollment) = replay.device_enrollment.as_deref() else {
        return Ok(false);
    };
    enroll_precommit::erase_refused_pending_enrollment_if_clear(
        storage,
        enrollment,
        replay.found_removal,
        completed,
    )
}

/// Cleans up after a run that ends without a result of its own.
pub(crate) fn clean_up_unfinished_run<H: EngineHostCallbacks>(
    host: &H,
    run: &TapeRun,
    effects: &mut Vec<HostEffect>,
) {
    let mut storage = HostStoragePort::new(host);
    let _ = cleanup_refused_precommit(&mut storage, &run.precommit_replay, &run.completed);
    run.precommit_replay.tell_of_removal(effects);
}

/// Durable row a step has written inside its savepoint, to be kept when its
/// other writes are undone before the outgoing request leaves.
pub(crate) enum YieldPrecommit {
    RotationMarker {
        user_id: String,
        target_key_epoch: i64,
    },
    OrgProvisioningAttempt(Box<org_ops::OrganizationProvisioningAttempt>),
    PendingDeviceEnrollment(Box<enroll_precommit::PendingDeviceEnrollmentPrecommit>),
    GroupChange(Box<PrincipalMutationJournalRow>),
}

fn is_org_create_request(request: &HttpRequest) -> bool {
    if !matches!(request.method, HttpMethod::Post) {
        return false;
    }
    let path = request.url.split(['?', '#']).next().unwrap_or("");
    path.ends_with("/organizations")
}

fn read_org_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    user_id: &str,
    request: &HttpRequest,
) -> Result<Option<YieldPrecommit>, SyncError> {
    if !is_org_create_request(request) {
        return Ok(None);
    }
    let body: Value =
        tearleads_engine::json_build::parse_json_slice(&request.body).map_err(|err| {
            SyncError::Protocol(format!(
                "organization creation request body is not valid JSON: {err}"
            ))
        })?;
    let organization_id = body
        .get("organizationId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            SyncError::protocol("organization creation request is missing organizationId")
        })?;
    let attempt = org_ops::get_org_provisioning_attempt_by_organization_id(
        storage,
        user_id,
        organization_id,
    )?
    .ok_or_else(|| {
        SyncError::protocol("missing organization provisioning attempt before POST /organizations")
    })?;
    Ok(Some(YieldPrecommit::OrgProvisioningAttempt(Box::new(
        attempt,
    ))))
}

/// Reads the pre-commit row if `request` is a mutation whose durable handoff
/// row must survive rollback before the request leaves.
pub(crate) fn read_yield_precommit<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: &RemoteTapeSpec,
    request: &HttpRequest,
) -> Result<Option<YieldPrecommit>, SyncError> {
    match spec {
        RemoteTapeSpec::AuthWorkflow(auth) => match &**auth {
            AuthWorkflowSpec::RemoveDevice(remove) => {
                if !matches!(request.method, HttpMethod::Put) {
                    return Ok(None);
                }
                let epoch = enroll_repo::get_pending_personal_org_rotation(
                    storage,
                    api_origin,
                    &remove.user_id,
                )?;
                Ok(
                    epoch.map(|target_key_epoch| YieldPrecommit::RotationMarker {
                        user_id: remove.user_id.clone(),
                        target_key_epoch,
                    }),
                )
            }
            AuthWorkflowSpec::EnrollDevice(enroll) => {
                Ok(enroll_precommit::read_pending_device_enrollment(
                    storage,
                    api_origin,
                    Some(&enroll.user_id),
                    false,
                    request,
                )?
                .map(|pre| YieldPrecommit::PendingDeviceEnrollment(Box::new(pre))))
            }
            AuthWorkflowSpec::Login(_) | AuthWorkflowSpec::RecoverWithSeedPhrase(_) => {
                let removes_others = matches!(
                    &**auth,
                    AuthWorkflowSpec::RecoverWithSeedPhrase(recover)
                        if recover.remove_other_devices
                );
                Ok(enroll_precommit::read_pending_device_enrollment(
                    storage,
                    api_origin,
                    None,
                    removes_others,
                    request,
                )?
                .map(|pre| YieldPrecommit::PendingDeviceEnrollment(Box::new(pre))))
            }
            _ => Ok(None),
        },
        RemoteTapeSpec::OrgWorkflow(org) => match &**org {
            OrgWorkflowSpec::ProvisionOrganization(prov) => {
                read_org_provisioning_attempt(storage, &prov.user_id, request)
            }
            OrgWorkflowSpec::GroupCommit(change) if is_mutating_http_request(request) => {
                let scope_id = principal_mutation_journal_scope_id(&change.scope)?;
                let row = get_principal_mutation_journal(storage, &scope_id)?;
                Ok(row.map(|row| YieldPrecommit::GroupChange(Box::new(row))))
            }
            _ => Ok(None),
        },
        _ => Ok(None),
    }
}

/// Commits `precommit` before the request of its step is sent.
pub(crate) fn keep_yield_precommit<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    precommit: &YieldPrecommit,
    step_index: usize,
    now_iso: &str,
    replay: &mut TapePrecommitReplay,
) -> Result<(), SyncError> {
    match precommit {
        YieldPrecommit::RotationMarker {
            user_id,
            target_key_epoch,
        } => {
            let had_existing = replay.rotation_marker.is_none()
                && enroll_repo::get_pending_personal_org_rotation(storage, api_origin, user_id)?
                    .is_some();
            run_in_commit_savepoint(storage, |tx| {
                Ok(enroll_repo::mark_pending_personal_org_rotation(
                    tx,
                    api_origin,
                    user_id,
                    *target_key_epoch,
                    now_iso,
                )?)
            })?;
            if let Some(kept) = replay.rotation_marker.as_deref_mut() {
                kept.target_key_epoch = kept.target_key_epoch.max(*target_key_epoch);
                kept.step_index = step_index;
            } else if !had_existing {
                replay.rotation_marker = Some(Box::new(KeptRotationMarker {
                    api_origin: api_origin.to_owned(),
                    user_id: user_id.clone(),
                    target_key_epoch: *target_key_epoch,
                    step_index,
                }));
            }
            Ok(())
        }
        YieldPrecommit::OrgProvisioningAttempt(attempt) => {
            let prior = run_in_commit_savepoint(storage, |tx| {
                Ok(org_ops::upsert_org_provisioning_attempt(tx, attempt)?)
            })?;
            if let Some(state) = replay.org_attempt.as_deref_mut() {
                state
                    .last_replaced_organization_id
                    .clone_from(&attempt.replaced_organization_id);
            } else {
                replay.org_attempt = Some(Box::new(OrgAttemptReplayState {
                    user_id: attempt.user_id.clone(),
                    last_replaced_organization_id: attempt.replaced_organization_id.clone(),
                    prior,
                }));
            }
            Ok(())
        }
        YieldPrecommit::PendingDeviceEnrollment(pre) => {
            enroll_precommit::keep_pending_device_enrollment(
                storage,
                api_origin,
                pre,
                step_index,
                now_iso,
                &mut replay.device_enrollment,
            )
        }
        YieldPrecommit::GroupChange(row) => {
            // What an earlier run saved goes out again. It stays saved until this run ends,
            // which knows then what became of it.
            if replay.group_change.is_none()
                && get_principal_mutation_journal(storage, &row.scope_id)?.as_ref() == Some(&**row)
            {
                return Ok(());
            }
            run_in_commit_savepoint(storage, |tx| {
                // An attempt that was refused may have been authored again.
                if let Some(kept) = replay.group_change.as_deref() {
                    let _ = clear_principal_mutation_journal(tx, &kept.row)?;
                }
                Ok(claim_principal_mutation_journal(tx, row)?)
            })?;
            replay.group_change = Some(Box::new(KeptGroupChange {
                row: (**row).clone(),
                step_index,
            }));
            Ok(())
        }
    }
}

/// Ends a step whose marker could not be kept, so that its request is not sent.
pub(crate) fn refuse_unmarked_request(
    err: &SyncError,
    completed: &[RecordedHttpStep],
) -> RemoteStepOutcome {
    let may_have_committed = completed
        .iter()
        .any(RecordedHttpStep::server_may_have_committed);
    RemoteStepOutcome::Finished {
        ok: false,
        payload: encode_sync_error_payload(err, may_have_committed),
        invalidate_slices: Vec::new(),
    }
}

/// Rotates the groups that still have an older user key. It settles a marked
/// rotation first, so that the keys below are the user's newest.
#[allow(clippy::too_many_arguments)]
pub(crate) fn exec_settled_personal_org_rotation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &FlushPersonalOrgRotationSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    if !spec.include_all_members {
        let settled = settle_unanswered_rotation(
            storage,
            client.as_sync_client_mut(),
            &PureRustBulkCrypto,
            &spec.user_id,
            i64::try_from(now_ms).unwrap_or(i64::MAX),
            now_iso,
        )?;
        let ended = match settled {
            UnansweredRotation::Settled => None,
            UnansweredRotation::Open => Some(("unanswered", Vec::new())),
            // The keys of this install are gone, and what shows them has to know.
            UnansweredRotation::Removed => Some(("none", vec!["runtime", "system-monitor"])),
        };
        if let Some((status, invalidate_slices)) = ended {
            return Ok((
                tearleads_engine::json_obj! { "status": status, "rotatedAdmins": false, "rotatedMembers": false },
                invalidate_slices,
            ));
        }
    }
    exec_flush_personal_org_rotation(storage, client, rng, held, executor, spec, now_ms, now_iso)
}
