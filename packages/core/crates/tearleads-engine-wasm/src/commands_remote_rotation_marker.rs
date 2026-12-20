//! Durable pre-request state that must outlive a yielding tape step's rollback.
//!
//! A tape step undoes its SQLite writes when it sends a request, so that the
//! next pass can replay cleanly. Certain handoff rows have to outlive that:
//! - A key-rotation marker (`RemoveDevice` / `RotateDeviceKeyEpoch`), so an app
//!   that closes before the answer arrives still rotates the user's groups.
//! - An organization provisioning attempt (`ProvisionOrganization` /
//!   `CreateOrganization`), so an app that closes while `POST /organizations`
//!   is in flight replays the same signed request instead of creating a second
//!   organization.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, StoragePort};
use tearleads_client::repos::device_enrollments::{
    get_pending_personal_org_rotation, mark_pending_personal_org_rotation,
};
use tearleads_client::repos::org_ops::{
    OrganizationProvisioningAttempt, delete_org_provisioning_attempt,
    get_org_provisioning_attempt_by_organization_id, upsert_org_provisioning_attempt,
};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::auth::unanswered_rotation::{UnansweredRotation, settle_unanswered_rotation};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::commands_remote_org_admission::{
    FlushPersonalOrgRotationSpec, exec_flush_personal_org_rotation,
};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec, encode_sync_error_payload,
    is_mutating_http_request, run_in_commit_savepoint,
};
use crate::sync_effects::StepHttpPort;

/// Snapshot of `organization_provisioning_attempts` from before this tape run
/// first pre-committed a row ahead of `POST /organizations`, paired with the
/// latest pre-committed row key so subsequent replay passes inside the workflow
/// savepoint start from the exact pre-workflow table state.
pub(crate) struct OrgAttemptReplayState {
    user_id: String,
    last_replaced_organization_id: String,
    prior: Option<OrganizationProvisioningAttempt>,
}

/// Restores `organization_provisioning_attempts` inside a tape-replay savepoint
/// to the state that existed before this tape run pre-committed any attempt row.
pub(crate) fn restore_org_attempt_for_replay<S: StoragePort + ?Sized>(
    tx: &mut S,
    replay: &OrgAttemptReplayState,
) -> Result<(), SyncError> {
    let _ = delete_org_provisioning_attempt(
        tx,
        &replay.last_replaced_organization_id,
        &replay.user_id,
        None,
    )?;
    if let Some(prior) = &replay.prior {
        let _ = upsert_org_provisioning_attempt(tx, prior)?;
    }
    Ok(())
}

/// Durable row a step has written inside its savepoint, to be kept when its
/// other writes are undone before the outgoing request leaves.
pub(crate) enum YieldPrecommit {
    RotationMarker {
        user_id: String,
        target_key_epoch: i64,
    },
    OrgProvisioningAttempt(Box<OrganizationProvisioningAttempt>),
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
    let body: Value = serde_json::from_slice(&request.body).map_err(|err| {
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
    let attempt =
        get_org_provisioning_attempt_by_organization_id(storage, user_id, organization_id)?
            .ok_or_else(|| {
                SyncError::protocol(
                    "missing organization provisioning attempt before POST /organizations",
                )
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
        RemoteTapeSpec::AuthWorkflow(auth) => {
            let (AuthWorkflowSpec::RemoveDevice { user_id, .. }
            | AuthWorkflowSpec::RotateDeviceKeyEpoch { user_id, .. }) = &**auth
            else {
                return Ok(None);
            };
            if !is_mutating_http_request(request) {
                return Ok(None);
            }
            let epoch = get_pending_personal_org_rotation(storage, api_origin, user_id)?;
            Ok(
                epoch.map(|target_key_epoch| YieldPrecommit::RotationMarker {
                    user_id: user_id.clone(),
                    target_key_epoch,
                }),
            )
        }
        RemoteTapeSpec::OrgWorkflow(org) => {
            let (OrgWorkflowSpec::ProvisionOrganization { user_id, .. }
            | OrgWorkflowSpec::CreateOrganization { user_id, .. }) = &**org
            else {
                return Ok(None);
            };
            read_org_provisioning_attempt(storage, user_id, request)
        }
        _ => Ok(None),
    }
}

/// Commits `precommit` before the request of its step is sent.
pub(crate) fn keep_yield_precommit<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    precommit: &YieldPrecommit,
    now_iso: &str,
    org_attempt_replay: &mut Option<Box<OrgAttemptReplayState>>,
) -> Result<(), SyncError> {
    match precommit {
        YieldPrecommit::RotationMarker {
            user_id,
            target_key_epoch,
        } => run_in_commit_savepoint(storage, |tx| {
            Ok(mark_pending_personal_org_rotation(
                tx,
                api_origin,
                user_id,
                *target_key_epoch,
                now_iso,
            )?)
        }),
        YieldPrecommit::OrgProvisioningAttempt(attempt) => {
            let prior = run_in_commit_savepoint(storage, |tx| {
                Ok(upsert_org_provisioning_attempt(tx, attempt)?)
            })?;
            if let Some(state) = org_attempt_replay.as_deref_mut() {
                state
                    .last_replaced_organization_id
                    .clone_from(&attempt.replaced_organization_id);
            } else {
                *org_attempt_replay = Some(Box::new(OrgAttemptReplayState {
                    user_id: attempt.user_id.clone(),
                    last_replaced_organization_id: attempt.replaced_organization_id.clone(),
                    prior,
                }));
            }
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
                json!({ "status": status, "rotatedAdmins": false, "rotatedMembers": false }),
                invalidate_slices,
            ));
        }
    }
    exec_flush_personal_org_rotation(storage, client, rng, held, executor, spec, now_ms, now_iso)
}
