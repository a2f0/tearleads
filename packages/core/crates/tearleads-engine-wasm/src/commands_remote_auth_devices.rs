//! Device enrollment, field updates, removal, and key-epoch rotation
//! operations of `remoteAuthWorkflow`.

use serde_json::Value;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::{
    DeviceEnrollmentOutcome, decode_enrollment_keys, enroll_user_device,
};
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::auth::device_management::{
    DeviceFieldUpdate, DeviceMutationActor, UpdateUserDeviceFieldOutcome, remove_user_device,
    rotate_user_device_key_epoch, update_user_device_field,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::step_self_keys::install_user_key_epochs_into_executor;
use zeroize::Zeroizing;

use crate::commands_remote_auth::{AuthExecCtx, AuthWorkflowSpec};
use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::host_bridge::EngineHostCallbacks;

fn install_zeroized_user_epochs(
    executor: Option<&mut tearleads_engine::sync::executor::DefaultSyncLaneExecutor>,
    user_id: &str,
    chain_state_hash: &str,
    secrets: &[Zeroizing<[u8; 32]>],
) -> Result<(), SyncError> {
    if let Some(exec) = executor {
        let raw = Zeroizing::new(secrets.iter().map(|s| **s).collect::<Vec<[u8; 32]>>());
        let _ = install_user_key_epochs_into_executor(exec, user_id, chain_state_hash, &raw)?;
    }
    Ok(())
}

fn load_enrolled_actor<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    user_id: &str,
) -> Result<OwnedDeviceActor, SyncError> {
    let api_origin = ctx.client.api_origin().to_owned();
    let row = get_user_device_enrollment(ctx.storage, &api_origin, user_id)?.ok_or_else(|| {
        SyncError::Protocol("no active enrolled device found for device mutation".to_owned())
    })?;
    if row.status != DeviceEnrollmentStatus::Enrolled {
        return Err(SyncError::Protocol(format!(
            "local device enrollment is not active (status={})",
            row.status.as_str()
        )));
    }
    let keys = decode_enrollment_keys(&row)?;
    Ok(OwnedDeviceActor::Device {
        device_id: keys.device_id,
        signing_secret_key: keys.signing_secret_key,
        encapsulation_secret_key: keys.encapsulation_secret_key,
    })
}

fn resolve_actor_borrow<'a>(
    actor: &'a OwnedDeviceActor,
    enrolled: Option<&'a OwnedDeviceActor>,
) -> Result<DeviceMutationActor<'a>, SyncError> {
    actor
        .borrow()
        .or_else(|| enrolled.and_then(OwnedDeviceActor::borrow))
        .ok_or_else(|| SyncError::Protocol("missing device mutation actor".to_owned()))
}

/// The result of `renameDevice` (`label`) or `updateDeviceDescriptor`
/// (`descriptor`), `null` when the field was cleared.
pub(crate) fn field_update_json(outcome: UpdateUserDeviceFieldOutcome) -> Value {
    match outcome.update {
        DeviceFieldUpdate::Label(label) => json_obj! {
            "deviceId": outcome.device_id,
            "label": label,
            "version": outcome.version,
            "stateHash": outcome.state_hash,
        },
        DeviceFieldUpdate::Descriptor(descriptor) => json_obj! {
            "deviceId": outcome.device_id,
            "descriptor": descriptor_json(descriptor.as_ref()),
            "version": outcome.version,
            "stateHash": outcome.state_hash,
        },
    }
}

pub(crate) fn descriptor_json(descriptor: Option<&UserDeviceDescriptor>) -> Value {
    descriptor.map_or(Value::Null, |d| {
        json_obj! {
            "platform": d.platform.as_str(),
            "os": &d.os,
        }
    })
}

pub(crate) fn execute_device_enrollment<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        AuthWorkflowSpec::EnrollDevice {
            user_id,
            root_keys,
            label,
            descriptor,
        } => {
            let outcome = enroll_user_device(
                ctx.storage,
                ctx.client,
                &PureRustBulkCrypto,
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
                } => {
                    install_zeroized_user_epochs(
                        ctx.executor.as_deref_mut(),
                        user_id,
                        &chain_state_hash,
                        &key_epoch_secrets,
                    )?;
                    json_obj! {
                        "outcome": "enrolled",
                        "deviceId": enrollment.device_id,
                        "chainVersion": chain_version,
                        "chainStateHash": chain_state_hash,
                        "keyEpochCount": key_epoch_secrets.len(),
                    }
                }
                DeviceEnrollmentOutcome::Removed { enrollment } => json_obj! {
                    "outcome": "removed",
                    "deviceId": enrollment.device_id,
                },
            };
            Ok((data, vec!["runtime", "system-monitor"]))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in enrollment handler".to_owned(),
        )),
    }
}

pub(crate) fn execute_device_field_update<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::UpdateDeviceField {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            target_device_id,
            update,
        } => {
            let enrolled_owned = if matches!(actor, OwnedDeviceActor::EnrolledDevice) {
                Some(load_enrolled_actor(ctx, user_id)?)
            } else {
                None
            };
            let borrowed_actor = resolve_actor_borrow(actor, enrolled_owned.as_ref())?;
            let outcome = update_user_device_field(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                borrowed_actor,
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
            let enrolled_owned = if matches!(actor, OwnedDeviceActor::EnrolledDevice) {
                Some(load_enrolled_actor(ctx, user_id)?)
            } else {
                None
            };
            let borrowed_actor = resolve_actor_borrow(actor, enrolled_owned.as_ref())?;
            let res = remove_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                borrowed_actor,
                target_device_id,
                ctx.now_iso,
            )?;
            if !res.removed_current_device {
                install_zeroized_user_epochs(
                    ctx.executor.as_deref_mut(),
                    user_id,
                    &res.state_hash,
                    &res.key_epoch_secrets,
                )?;
            }
            Ok((
                json_obj! {
                    "removedDeviceId": res.removed_device_id,
                    "version": res.version,
                    "keyEpoch": res.key_epoch,
                    "stateHash": res.state_hash,
                    "removedCurrentDevice": res.removed_current_device,
                    "keyEpochCount": res.key_epoch_secrets.len(),
                },
                vec!["runtime", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::RotateDeviceKeyEpoch {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
        } => {
            let enrolled_owned = if matches!(actor, OwnedDeviceActor::EnrolledDevice) {
                Some(load_enrolled_actor(ctx, user_id)?)
            } else {
                None
            };
            let borrowed_actor = resolve_actor_borrow(actor, enrolled_owned.as_ref())?;
            let res = rotate_user_device_key_epoch(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                borrowed_actor,
                ctx.now_iso,
            )?;
            install_zeroized_user_epochs(
                ctx.executor.as_deref_mut(),
                user_id,
                &res.state_hash,
                &res.key_epoch_secrets,
            )?;
            Ok((
                json_obj! {
                    "version": res.version,
                    "keyEpoch": res.key_epoch,
                    "stateHash": res.state_hash,
                    "keyEpochCount": res.key_epoch_secrets.len(),
                },
                vec!["runtime", "system-monitor"],
            ))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device remove/rotate handler".to_owned(),
        )),
    }
}
