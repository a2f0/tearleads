//! What a failed attempt to create an organization leaves behind on this device.

use serde_json::Value;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::sync::sync_effects::StepHttpPort;

/// This device's stored user key, next to the newest state it has verified.
#[derive(PartialEq, Eq)]
pub(crate) enum StoredKey {
    Current,
    Behind,
    /// The device was removed, and its keys are erased.
    Removed,
}

pub(crate) fn stored_key<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    user_id: &str,
) -> Result<StoredKey, SyncError> {
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let Some(row) = get_user_device_enrollment(storage, &api_origin, user_id)? else {
        return Ok(StoredKey::Current);
    };
    if row.status == DeviceEnrollmentStatus::Removed {
        return Ok(StoredKey::Removed);
    }
    let newest = RecipientCheckpoints::load(storage)?;
    Ok(match newest.check_user(user_id, &row.chain_state_hash) {
        Ok(()) => StoredKey::Current,
        Err(_) => StoredKey::Behind,
    })
}

/// Ends the step with a result, which keeps its writes, if the client has just
/// verified that this device was removed or that its key is old. An error would
/// undo that. One that shows tampering is recorded here, since only errors are
/// recorded by the caller. Later attempts get the same code while the server goes
/// on refusing the new key.
pub(crate) fn keep_verified_key_state<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    user_id: &str,
    key_before: &StoredKey,
    err: SyncError,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let code = match stored_key(storage, client, user_id)? {
        StoredKey::Removed => "device_removed",
        StoredKey::Behind
            if *key_before == StoredKey::Current
                || matches!(err, SyncError::RecipientBehind(_)) =>
        {
            "user_key_behind"
        }
        _ => return Err(err),
    };
    record_keying_security_incident(
        storage,
        &KeyingIncidentSubject::principal(
            Some(client.as_sync_client().api_origin()),
            "provisionOrganization",
        ),
        &err,
        now_iso,
    );
    Ok((
        tearleads_engine::json_obj! {
            "outcome": "failed",
            "code": code,
            "error": err.to_string(),
        },
        vec!["runtime", "system-monitor"],
    ))
}
