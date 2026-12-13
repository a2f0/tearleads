//! Device enrollment, listing, field updates, removal, and key-epoch rotation
//! operations of `remoteAuthWorkflow`.

use serde_json::{Value, json};
use tearleads_engine::auth::device_enrollment::{
    DeviceEnrollmentOutcome, enroll_user_device, fetch_optional_verified_device_chain,
    self_pin_root_identity,
};
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::auth::device_management::{
    DeviceFieldUpdate, UpdateUserDeviceFieldOutcome, list_user_devices, remove_user_device,
    rotate_user_device_key_epoch, update_user_device_field,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;

use crate::commands_remote_auth::{AuthExecCtx, AuthWorkflowSpec};
use crate::host_bridge::EngineHostCallbacks;

/// The result of `renameDevice` (`label`) or `updateDeviceDescriptor`
/// (`descriptor`), `null` when the field was cleared.
pub(crate) fn field_update_json(outcome: UpdateUserDeviceFieldOutcome) -> Value {
    match outcome.update {
        DeviceFieldUpdate::Label(label) => json!({
            "deviceId": outcome.device_id,
            "label": label,
            "version": outcome.version,
            "stateHash": outcome.state_hash,
        }),
        DeviceFieldUpdate::Descriptor(descriptor) => json!({
            "deviceId": outcome.device_id,
            "descriptor": descriptor_json(descriptor.as_ref()),
            "version": outcome.version,
            "stateHash": outcome.state_hash,
        }),
    }
}

fn descriptor_json(descriptor: Option<&UserDeviceDescriptor>) -> Value {
    descriptor.map_or(Value::Null, |d| {
        json!({
            "platform": d.platform.as_str(),
            "os": d.os,
        })
    })
}

pub(crate) fn execute_device_enrollment<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::DeviceStateRead {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            self_pin_root,
        } => {
            if *self_pin_root {
                let api_origin = ctx.client.api_origin().to_owned();
                let _ = self_pin_root_identity(
                    ctx.storage,
                    &api_origin,
                    user_id,
                    root_signing_public_key,
                    root_recovery_public_key,
                    ctx.now_iso,
                )?;
            }
            let snap = fetch_optional_verified_device_chain(
                ctx.storage,
                ctx.client,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                ctx.now_iso,
            )?;
            let data = match snap {
                None => json!({ "present": false }),
                Some(s) => json!({
                    "present": true,
                    "headVersion": s.checkpoint.version,
                    "headStateHash": s.checkpoint.state_hash,
                    "headKeyEpoch": s.head_key_epoch,
                    "headUserEncryptionKeyFingerprint": s.head_state.user_encryption_key_fingerprint,
                    "headUserEncryptionPublicKey": s.head_user_encryption_public_key,
                    "activeDeviceCount": s.head_state.devices.len(),
                    "activeDeviceIds": s
                        .head_state
                        .devices
                        .iter()
                        .map(|d| d.device_id.as_str())
                        .collect::<Vec<_>>(),
                }),
            };
            Ok((data, vec!["runtime", "system-monitor"]))
        }
        AuthWorkflowSpec::EnrollDevice {
            user_id,
            root_keys,
            label,
            descriptor,
        } => {
            let outcome = enroll_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_keys,
                label.as_deref(),
                descriptor.as_ref(),
                ctx.now_iso,
            )?;
            let data = match outcome {
                DeviceEnrollmentOutcome::Enrolled {
                    enrollment,
                    chain_version,
                    chain_state_hash,
                    key_epoch_secrets,
                } => json!({
                    "outcome": "enrolled",
                    "deviceId": enrollment.device_id,
                    "chainVersion": chain_version,
                    "chainStateHash": chain_state_hash,
                    "keyEpochCount": key_epoch_secrets.len(),
                }),
                DeviceEnrollmentOutcome::Removed { enrollment } => json!({
                    "outcome": "removed",
                    "deviceId": enrollment.device_id,
                }),
            };
            Ok((data, vec!["runtime", "system-monitor"]))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in enrollment handler".to_owned(),
        )),
    }
}

pub(crate) fn execute_device_list_or_update<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::ListDevices {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            unwrap_secret_key,
            current_device_id,
        } => {
            let devices = list_user_devices(
                ctx.storage,
                ctx.client,
                crypto,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                unwrap_secret_key,
                current_device_id.as_deref(),
                ctx.now_iso,
            )?;
            let items: Vec<Value> = devices
                .into_iter()
                .map(|d| {
                    json!({
                        "deviceId": d.device_id,
                        "signingKeyFingerprint": d.signing_key_fingerprint,
                        "encapsulationKeyFingerprint": d.encapsulation_key_fingerprint,
                        "addedAt": d.added_at,
                        "label": d.label,
                        "descriptor": descriptor_json(d.descriptor.as_ref()),
                        "isCurrentDevice": d.is_current_device,
                    })
                })
                .collect();
            Ok((json!({ "devices": items }), Vec::new()))
        }
        AuthWorkflowSpec::UpdateDeviceField {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            target_device_id,
            update,
        } => {
            let outcome = update_user_device_field(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor.borrow(),
                target_device_id,
                update.clone(),
                ctx.now_iso,
            )?;
            Ok((
                field_update_json(outcome),
                vec!["runtime", "system-monitor"],
            ))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device list/update handler".to_owned(),
        )),
    }
}

pub(crate) fn execute_device_remove_or_rotate<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::RemoveDevice {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            target_device_id,
        } => {
            let res = remove_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor.borrow(),
                target_device_id,
                ctx.now_iso,
            )?;
            Ok((
                json!({
                    "removedDeviceId": res.removed_device_id,
                    "version": res.version,
                    "keyEpoch": res.key_epoch,
                    "stateHash": res.state_hash,
                    "removedCurrentDevice": res.removed_current_device,
                    "keyEpochCount": res.key_epoch_secrets.len(),
                }),
                vec!["runtime", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::RotateDeviceKeyEpoch {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
        } => {
            let res = rotate_user_device_key_epoch(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor.borrow(),
                ctx.now_iso,
            )?;
            Ok((
                json!({
                    "version": res.version,
                    "keyEpoch": res.key_epoch,
                    "stateHash": res.state_hash,
                    "keyEpochCount": res.key_epoch_secrets.len(),
                }),
                vec!["runtime", "system-monitor"],
            ))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device remove/rotate handler".to_owned(),
        )),
    }
}
