//! Durable pre-commit, replay-restoration, and refusal-erasure helpers for
//! `EnrollDevice` and `RecoverWithSeedPhrase` `PUT /auth/device-state` steps.

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, PendingPersonalOrgRotation, UserDeviceEnrollment,
    get_pending_personal_org_rotation, get_user_device_enrollment,
    mark_pending_personal_org_rotation, read_pending_personal_org_rotation,
    restore_pending_personal_org_rotation, restore_precommitted_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_engine::sync::SyncError;
use zeroize::Zeroize as _;

use crate::remote_tape::{RecordedHttpStep, run_in_commit_savepoint};

fn zeroize_enrollment_secrets(row: &mut UserDeviceEnrollment) {
    row.signing_private_key.zeroize();
    row.encapsulation_secret_key.zeroize();
    row.key_epoch_secrets.zeroize();
}

/// The row that says that the device of `prev` was removed. The repository stores
/// such a row without any key.
fn removed_row(prev: &UserDeviceEnrollment, updated_at: &str) -> UserDeviceEnrollment {
    let mut row = UserDeviceEnrollment {
        status: DeviceEnrollmentStatus::Removed,
        updated_at: updated_at.to_owned(),
        ..prev.clone()
    };
    zeroize_enrollment_secrets(&mut row);
    row
}

/// Whether the server refused the session, the plan or the pace, and not the device. It
/// can still accept the same keys then.
fn spares_the_device(refusal: &HttpResponse) -> bool {
    matches!(refusal.status, 401 | 402 | 408 | 429)
        || (refusal.status == 403
            && tearleads_engine::json_build::parse_json_slice(&refusal.body).is_ok_and(|body| {
                body.get("code").and_then(Value::as_str) == Some("organization_two_factor_required")
            }))
}

/// Pending `user_device_enrollments` row (plus optional pending rotation marker
/// for recovery with `removeOtherDevices`) extracted from a yielding tape step
/// immediately ahead of `PUT /auth/device-state`.
pub(crate) struct PendingDeviceEnrollmentPrecommit {
    pub(crate) enrollment: UserDeviceEnrollment,
    pub(crate) adds_pending_device: bool,
    pub(crate) pending_rotation_epoch: Option<i64>,
}

impl Drop for PendingDeviceEnrollmentPrecommit {
    fn drop(&mut self) {
        zeroize_enrollment_secrets(&mut self.enrollment);
    }
}

/// Pre-workflow snapshot of `user_device_enrollments` (and any prior rotation
/// marker) so subsequent replay passes inside the workflow savepoint start from
/// the exact pre-workflow table state and clear server refusals (`4xx`) erase
/// refused candidate keys cleanly.
pub(crate) struct DeviceEnrollmentReplayState {
    api_origin: String,
    user_id: String,
    prior_enrollment: Option<UserDeviceEnrollment>,
    prior_rotation_marker: Option<PendingPersonalOrgRotation>,
    wrote_rotation_marker: bool,
    precommitted_device_id: String,
    adds_pending_device: bool,
    put_step_indices: Vec<usize>,
}

impl Drop for DeviceEnrollmentReplayState {
    fn drop(&mut self) {
        if let Some(prior) = &mut self.prior_enrollment {
            zeroize_enrollment_secrets(prior);
        }
    }
}

fn is_device_state_put_request(request: &HttpRequest) -> bool {
    if !matches!(request.method, HttpMethod::Put) {
        return false;
    }
    let path = request.url.split(['?', '#']).next().unwrap_or("");
    path.ends_with("/auth/device-state")
}

/// Reads the pending enrollment row (and, for `remove_other_devices` recovery,
/// any rotation marker) written inside the yielding savepoint ahead of
/// `PUT /auth/device-state`.
pub(crate) fn read_pending_device_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    expected_user_id: Option<&str>,
    include_rotation_marker: bool,
    request: &HttpRequest,
) -> Result<Option<PendingDeviceEnrollmentPrecommit>, SyncError> {
    if !is_device_state_put_request(request) {
        return Ok(None);
    }
    let body: Value =
        tearleads_engine::json_build::parse_json_slice(&request.body).map_err(|err| {
            SyncError::Protocol(format!(
                "device state commit request body is not valid JSON: {err}"
            ))
        })?;
    let user_id = body
        .get("link")
        .and_then(|link| link.get("state"))
        .and_then(|state| state.get("userId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            SyncError::protocol("device state commit request is missing link.state.userId")
        })?;
    if let Some(expected) = expected_user_id
        && expected != user_id
    {
        return Err(SyncError::protocol(
            "device state commit userId disagrees with workflow userId",
        ));
    }
    let enrollment = get_user_device_enrollment(storage, api_origin, user_id)?
        .filter(|row| row.status == DeviceEnrollmentStatus::Pending)
        .ok_or_else(|| {
            SyncError::protocol("missing pending device enrollment before PUT /auth/device-state")
        })?;
    let adds_pending_device = body
        .get("link")
        .and_then(|link| link.get("addedDeviceKeys"))
        .and_then(Value::as_array)
        .is_some_and(|keys| {
            keys.iter().any(|entry| {
                entry.get("deviceId").and_then(Value::as_str) == Some(enrollment.device_id.as_str())
            })
        });
    let pending_rotation_epoch = if include_rotation_marker {
        get_pending_personal_org_rotation(storage, api_origin, user_id)?
    } else {
        None
    };
    Ok(Some(PendingDeviceEnrollmentPrecommit {
        enrollment,
        adds_pending_device,
        pending_rotation_epoch,
    }))
}

/// Durably commits `pre` before `PUT /auth/device-state` leaves and records the
/// pre-workflow snapshot for replay and refusal cleanup.
pub(crate) fn keep_pending_device_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    pre: &PendingDeviceEnrollmentPrecommit,
    step_index: usize,
    now_iso: &str,
    replay: &mut Option<Box<DeviceEnrollmentReplayState>>,
) -> Result<(), SyncError> {
    let user_id = &pre.enrollment.user_id;
    let (prior_enrollment, prior_rotation_marker) =
        run_in_savepoint(storage, "precommit_device_enrollment", |tx| {
            let existing = get_user_device_enrollment(tx, api_origin, user_id)?;
            let prior_rotation = read_pending_personal_org_rotation(tx, api_origin, user_id)?;
            if let Some(prev) = &existing
                && prev.status != DeviceEnrollmentStatus::Removed
                && prev.device_id != pre.enrollment.device_id
            {
                let _ = save_user_device_enrollment(tx, &removed_row(prev, now_iso), false)?;
            }
            let _ = save_user_device_enrollment(tx, &pre.enrollment, true)?;
            if let Some(epoch) = pre.pending_rotation_epoch {
                mark_pending_personal_org_rotation(tx, api_origin, user_id, epoch, now_iso)?;
            }
            Ok::<_, RepoError>((existing, prior_rotation))
        })?;
    if let Some(state) = replay.as_deref_mut() {
        if let Some(mut prior) = prior_enrollment {
            zeroize_enrollment_secrets(&mut prior);
        }
        state
            .precommitted_device_id
            .clone_from(&pre.enrollment.device_id);
        state.adds_pending_device = pre.adds_pending_device;
        state.wrote_rotation_marker =
            state.wrote_rotation_marker || pre.pending_rotation_epoch.is_some();
        if !state.put_step_indices.contains(&step_index) {
            state.put_step_indices.push(step_index);
        }
    } else {
        *replay = Some(Box::new(DeviceEnrollmentReplayState {
            api_origin: api_origin.to_owned(),
            user_id: user_id.clone(),
            prior_enrollment,
            prior_rotation_marker,
            wrote_rotation_marker: pre.pending_rotation_epoch.is_some(),
            precommitted_device_id: pre.enrollment.device_id.clone(),
            adds_pending_device: pre.adds_pending_device,
            put_step_indices: vec![step_index],
        }));
    }
    Ok(())
}

/// Restores `user_device_enrollments` (and any pre-committed rotation marker)
/// inside a tape-replay savepoint to the exact state from before this tape run
/// first pre-committed a pending enrollment row.
pub(crate) fn restore_enrollment_for_replay<S: StoragePort + ?Sized>(
    tx: &mut S,
    replay: &DeviceEnrollmentReplayState,
) -> Result<(), SyncError> {
    let _ = restore_precommitted_user_device_enrollment(
        tx,
        &replay.api_origin,
        &replay.user_id,
        &replay.precommitted_device_id,
        replay.prior_enrollment.as_ref(),
    )?;
    if replay.wrote_rotation_marker {
        restore_pending_personal_org_rotation(
            tx,
            &replay.api_origin,
            &replay.user_id,
            replay.prior_rotation_marker.as_ref(),
        )?;
    }
    Ok(())
}

/// Erases pre-committed pending device keys (and restores any pre-committed
/// rotation marker) once the workflow fails and every `PUT /auth/device-state`
/// step in this run received a clear server refusal (`4xx`).
///
/// Leaves pre-committed keys intact whenever any `PUT /auth/device-state` may
/// have been committed by the server (`2xx`, `5xx`, or transport error), so a
/// subsequent retry adopts the committed device without enrolling a second one.
pub(crate) fn erase_refused_pending_enrollment_if_clear<S: StoragePort + ?Sized>(
    storage: &mut S,
    replay: &DeviceEnrollmentReplayState,
    completed: &[RecordedHttpStep],
) -> Result<bool, SyncError> {
    if replay.put_step_indices.is_empty() {
        return Ok(false);
    }
    let all_puts_clearly_refused = replay.put_step_indices.iter().all(|&idx| {
        completed
            .get(idx)
            .is_some_and(|step| !step.server_may_have_committed())
    });
    if !all_puts_clearly_refused {
        return Ok(false);
    }
    let latest_non_conflict_refusal = replay
        .put_step_indices
        .last()
        .and_then(|&idx| completed.get(idx)?.response.as_ref().ok())
        .filter(|resp| (400..500).contains(&resp.status) && resp.status != 409);
    // A prior `Pending` row does not come back if its device will not join the chain.
    // That is so if this run made keys for another device, as the chain had that one
    // as removed. It is also so if the latest PUT tried to add the device and got a
    // non-409 4xx refusal. A 409 conflict (which can mean an earlier run's PUT
    // committed that device) or a non-adding PUT restores `prior_enrollment`. So does
    // a refusal that says nothing about the device, unless this is a first enrollment.
    let given_up = replay.prior_enrollment.as_ref().filter(|prev| {
        prev.status == DeviceEnrollmentStatus::Pending
            && (prev.device_id != replay.precommitted_device_id
                || (replay.adds_pending_device
                    && latest_non_conflict_refusal
                        .is_some_and(|resp| prev.chain_version == 0 || !spares_the_device(resp))))
    });
    // Only a first enrollment leaves nothing behind. Without a row, the root key signs.
    let is_first = given_up.is_some_and(|prev| {
        prev.chain_version == 0 && prev.device_id == replay.precommitted_device_id
    });
    let removed = given_up.map(|prev| removed_row(prev, &prev.updated_at));
    let refusal_target = if is_first {
        None
    } else {
        removed.as_ref().or(replay.prior_enrollment.as_ref())
    };
    run_in_commit_savepoint(storage, |tx| {
        let erased = restore_precommitted_user_device_enrollment(
            tx,
            &replay.api_origin,
            &replay.user_id,
            &replay.precommitted_device_id,
            refusal_target,
        )?;
        if erased && replay.wrote_rotation_marker {
            restore_pending_personal_org_rotation(
                tx,
                &replay.api_origin,
                &replay.user_id,
                replay.prior_rotation_marker.as_ref(),
            )?;
        }
        Ok(erased)
    })
}
