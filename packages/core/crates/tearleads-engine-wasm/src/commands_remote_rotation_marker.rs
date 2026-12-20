//! The marker of a key rotation whose answer may never arrive.
//!
//! A step undoes its writes when it sends a request, so that the next one can
//! replay it. The marker has to outlive that: an app that closes before the answer
//! comes would otherwise never learn that the user's groups need the new key.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, StoragePort};
use tearleads_client::repos::device_enrollments::{
    get_pending_personal_org_rotation, mark_pending_personal_org_rotation,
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
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec, encode_sync_error_payload,
    is_mutating_http_request, run_in_commit_savepoint,
};
use crate::sync_effects::StepHttpPort;

/// A marker that a step has written, to be kept when its other writes are undone.
pub(crate) struct RotationMarker {
    user_id: String,
    target_key_epoch: i64,
}

/// Reads the marker if `request` is the change that may give the user a new key.
pub(crate) fn read_rotation_marker<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: &RemoteTapeSpec,
    request: &HttpRequest,
) -> Result<Option<RotationMarker>, SyncError> {
    let RemoteTapeSpec::AuthWorkflow(auth) = spec else {
        return Ok(None);
    };
    let (AuthWorkflowSpec::RemoveDevice { user_id, .. }
    | AuthWorkflowSpec::RotateDeviceKeyEpoch { user_id, .. }) = &**auth
    else {
        return Ok(None);
    };
    if !is_mutating_http_request(request) {
        return Ok(None);
    }
    let epoch = get_pending_personal_org_rotation(storage, api_origin, user_id)?;
    Ok(epoch.map(|target_key_epoch| RotationMarker {
        user_id: user_id.clone(),
        target_key_epoch,
    }))
}

/// Commits `marker` before the request of its step is sent.
pub(crate) fn keep_rotation_marker<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    marker: &RotationMarker,
    now_iso: &str,
) -> Result<(), SyncError> {
    run_in_commit_savepoint(storage, |tx| {
        Ok(mark_pending_personal_org_rotation(
            tx,
            api_origin,
            &marker.user_id,
            marker.target_key_epoch,
            now_iso,
        )?)
    })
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
