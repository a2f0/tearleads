//! Device enrollment, listing, field updates, removal, and key-epoch rotation
//! operations of `remoteAuthWorkflow`.

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_user_device_chain_checkpoint;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::auth::device_enrollment::{
    DeviceEnrollmentOutcome, decode_enrollment_keys, decode_key_epoch_secrets, enroll_user_device,
    fetch_optional_verified_device_chain, self_pin_root_identity,
};
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::auth::device_management::{
    DeviceFieldUpdate, DeviceMutationActor, UpdateUserDeviceFieldOutcome, list_user_devices,
    remove_user_device, rotate_user_device_key_epoch, update_user_device_field,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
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

#[inline(never)]
fn try_read_cached_single_device_enrollment<S: tearleads_client::ports::StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
) -> Result<Option<Value>, SyncError> {
    let Some(row) = get_user_device_enrollment(storage, api_origin, user_id)? else {
        return Ok(None);
    };
    if row.status != DeviceEnrollmentStatus::Enrolled || row.chain_version != 1 {
        return Ok(None);
    }
    let root_sig_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_rec_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    let Some(cp) =
        get_user_device_chain_checkpoint(storage, api_origin, user_id, &root_sig_fp, &root_rec_fp)?
    else {
        return Ok(None);
    };
    if cp.version != row.chain_version || cp.state_hash != row.chain_state_hash {
        return Ok(None);
    }
    let secrets = decode_key_epoch_secrets(&row.key_epoch_secrets).unwrap_or_default();
    let Some(head_secret) = secrets.last() else {
        return Ok(None);
    };
    let Some(dev_sig_bytes) = decode_canonical_base64(&row.signing_public_key) else {
        return Ok(None);
    };
    let enc_pair = derive_user_encryption_key_pair(head_secret)?;
    let enc_pk_b64 = encode_canonical_base64(&enc_pair.public_key);
    let enc_fp = hex_lower(&sha256_bytes(&enc_pair.public_key));
    let dev_sig_fp = hex_lower(&sha256_bytes(&dev_sig_bytes));
    Ok(Some(json!({
        "present": true,
        "headVersion": cp.version,
        "headStateHash": cp.state_hash,
        "headKeyEpoch": secrets.len(),
        "headUserEncryptionKeyFingerprint": enc_fp,
        "headUserEncryptionPublicKey": enc_pk_b64,
        "activeDeviceCount": 1,
        "activeDeviceIds": [row.device_id],
        "deviceSigners": [{
            "deviceId": row.device_id,
            "signingKeyFingerprint": dev_sig_fp,
            "signingPublicKeyBase64": row.signing_public_key,
        }],
    })))
}

fn exec_device_state_read<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let AuthWorkflowSpec::DeviceStateRead {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        self_pin_root,
        use_cached_enrollment,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected DeviceStateRead spec".to_owned(),
        ));
    };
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
    if *use_cached_enrollment {
        let api_origin = ctx.client.api_origin().to_owned();
        if let Some(cached) = try_read_cached_single_device_enrollment(
            ctx.storage,
            &api_origin,
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
        )? {
            return Ok((cached, vec!["runtime", "system-monitor"]));
        }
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
        Some(s) => {
            let device_signers: Vec<Value> = s
                .device_public_keys
                .iter()
                .map(|(device_id, keys)| {
                    json!({
                        "deviceId": device_id,
                        "signingKeyFingerprint": hex_lower(&sha256_bytes(&keys.signing_public_key)),
                        "signingPublicKeyBase64": encode_canonical_base64(&keys.signing_public_key),
                    })
                })
                .collect();
            json!({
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
                "deviceSigners": device_signers,
            })
        }
    };
    Ok((data, vec!["runtime", "system-monitor"]))
}

pub(crate) fn execute_device_enrollment<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        AuthWorkflowSpec::DeviceStateRead { .. } => exec_device_state_read(ctx, spec),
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
                    json!({
                        "outcome": "enrolled",
                        "deviceId": enrollment.device_id,
                        "chainVersion": chain_version,
                        "chainStateHash": chain_state_hash,
                        "keyEpochCount": key_epoch_secrets.len(),
                    })
                }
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
            let api_origin = ctx.client.api_origin().to_owned();
            let enrolled_row = get_user_device_enrollment(ctx.storage, &api_origin, user_id)?;
            let enrolled_keys = match enrolled_row.as_ref() {
                Some(row) if row.status == DeviceEnrollmentStatus::Enrolled => {
                    Some(decode_enrollment_keys(row)?)
                }
                _ => None,
            };
            let unwrap_bytes: &[u8] = if let Some(ref key) = *unwrap_secret_key {
                key.as_slice()
            } else if let Some(ref keys) = enrolled_keys {
                keys.encapsulation_secret_key.as_slice()
            } else {
                return Err(SyncError::Protocol(
                    "listDevices requires unwrapSecretKeyBase64 or an active enrolled device"
                        .to_owned(),
                ));
            };
            let effective_current_device_id = current_device_id
                .as_deref()
                .or_else(|| enrolled_keys.as_ref().map(|k| k.device_id.as_str()));
            let devices = list_user_devices(
                ctx.storage,
                ctx.client,
                crypto,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                unwrap_bytes,
                effective_current_device_id,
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
