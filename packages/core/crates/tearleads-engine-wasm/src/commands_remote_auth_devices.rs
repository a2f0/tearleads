//! Device enrollment, field update, and removal operations of
//! `remoteAuthWorkflow`.

use serde_json::Value;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::{DeviceEnrollmentOutcome, enroll_user_device};
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::auth::device_management::{
    DeviceFieldUpdate, UpdateUserDeviceFieldOutcome, remove_user_device, update_user_device_field,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::logout_session;
use tearleads_engine::sync::step_self_keys::install_user_key_epochs_into_executor;
use zeroize::Zeroizing;

use crate::commands_remote_auth::{AuthExecCtx, AuthWorkflowSpec};
use crate::host_bridge::EngineHostCallbacks;
use crate::sync_stored_device::DeviceChangeSigner;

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
            from_retry,
        } => {
            if *from_retry
                && let Some(existing) =
                    get_user_device_enrollment(ctx.storage, ctx.client.api_origin(), user_id)?
                && existing.status == DeviceEnrollmentStatus::Removed
            {
                let _ = logout_session(ctx.client);
                return Ok((
                    json_obj! {
                        "outcome": "removed",
                        "deviceId": existing.device_id,
                    },
                    vec!["runtime", "system-monitor"],
                ));
            }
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
                DeviceEnrollmentOutcome::Removed { enrollment } => {
                    // Such an install keeps no session.
                    let _ = logout_session(ctx.client);
                    json_obj! {
                        "outcome": "removed",
                        "deviceId": enrollment.device_id,
                    }
                }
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
            let api_origin = ctx.client.api_origin();
            let signer = DeviceChangeSigner::pick(ctx.storage, api_origin, user_id, actor)?;
            let outcome = update_user_device_field(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                signer.actor(),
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

pub(crate) fn execute_device_removal<H: EngineHostCallbacks>(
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
            let api_origin = ctx.client.api_origin();
            let signer = DeviceChangeSigner::pick(ctx.storage, api_origin, user_id, actor)?;
            let res = remove_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                signer.actor(),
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
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device removal handler".to_owned(),
        )),
    }
}
