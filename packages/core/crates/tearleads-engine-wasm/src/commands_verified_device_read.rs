//! Device-chain reads (`deviceStateRead`, `listDevices`): what local state
//! answers, and how results are encoded.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin, get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::auth::device_enrollment::{
    VerifiedDeviceChainSnapshot, decode_enrollment_keys, decode_key_epoch_secrets,
};
use tearleads_engine::auth::device_management::UserDeviceSummary;
use tearleads_engine::auth::{DeviceChainReadStep, DeviceListRead, DeviceListReadStep};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::{json_arr, json_obj};

use crate::commands_remote_auth_devices::descriptor_json;
use crate::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::commands_verified_read::{PreparedRead, VerifiedRead};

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
    Ok(Some(json_obj! {
        "present": true,
        "headVersion": cp.version,
        "headStateHash": cp.state_hash,
        "headKeyEpoch": secrets.len(),
        "headUserEncryptionKeyFingerprint": enc_fp,
        "headUserEncryptionPublicKey": enc_pk_b64,
        "activeDeviceCount": 1,
        "activeDeviceIds": json_arr![&row.device_id],
        "deviceSigners": json_arr![json_obj! {
            "deviceId": row.device_id,
            "signingKeyFingerprint": dev_sig_fp,
            "signingPublicKeyBase64": row.signing_public_key,
        }],
    }))
}

/// Answers from a fresh local enrollment when the caller allows it, or prepares
/// the chain read. Writes nothing: a root that still needs its pin gets it along
/// with the read's result.
pub(crate) fn prepare_device_state_read<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: &AuthWorkflowSpec,
) -> Result<PreparedRead, SyncError> {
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
    let needs_pin = *self_pin_root
        && get_trusted_user_identity_pin(storage, api_origin, user_id)?.is_none_or(|pin| {
            pin.provenance < IdentityPinProvenance::SelfPin
                || pin.signing_key_fingerprint != hex_lower(&sha256_bytes(root_signing_public_key))
                || pin.encapsulation_key_fingerprint
                    != hex_lower(&sha256_bytes(root_recovery_public_key))
        });
    if *use_cached_enrollment
        && !needs_pin
        && let Some(cached) = try_read_cached_single_device_enrollment(
            storage,
            api_origin,
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
        )?
    {
        return Ok(PreparedRead::Local((
            cached,
            vec!["runtime", "system-monitor"],
        )));
    }
    let read = if *self_pin_root {
        DeviceChainReadStep::self_pinning
    } else {
        DeviceChainReadStep::pinned
    };
    Ok(PreparedRead::Remote(VerifiedRead::DeviceState(Box::new(
        read(user_id, root_signing_public_key, root_recovery_public_key),
    ))))
}

pub(crate) fn encode_device_state(snapshot: Option<&VerifiedDeviceChainSnapshot>) -> Value {
    let Some(s) = snapshot else {
        return json_obj! { "present": false };
    };
    let device_signers: Vec<Value> = s
        .device_public_keys
        .iter()
        .map(|(device_id, keys)| {
            json_obj! {
                "deviceId": device_id,
                "signingKeyFingerprint": hex_lower(&sha256_bytes(&keys.signing_public_key)),
                "signingPublicKeyBase64": encode_canonical_base64(&keys.signing_public_key),
            }
        })
        .collect();
    json_obj! {
        "present": true,
        "headVersion": s.checkpoint.version,
        "headStateHash": &s.checkpoint.state_hash,
        "headKeyEpoch": s.head_key_epoch,
        "headUserEncryptionKeyFingerprint": &s.head_state.user_encryption_key_fingerprint,
        "headUserEncryptionPublicKey": &s.head_user_encryption_public_key,
        "activeDeviceCount": s.head_state.devices.len(),
        "activeDeviceIds": s
            .head_state
            .devices
            .iter()
            .map(|d| d.device_id.as_str())
            .collect::<Vec<_>>(),
        "deviceSigners": device_signers,
    }
}

/// Resolves the key that opens the caller's envelope and prepares the listing.
pub(crate) fn prepare_device_list<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: AuthWorkflowSpec,
) -> Result<PreparedRead, SyncError> {
    let AuthWorkflowSpec::ListDevices {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        unwrap_secret_key,
        current_device_id,
    } = spec
    else {
        return Err(SyncError::Protocol("expected ListDevices spec".to_owned()));
    };
    // Without its keys, a removed device is not the one in use, even if it is on the list.
    // One whose enrollment is still pending here can be.
    let own = get_user_device_enrollment(storage, api_origin, &user_id)?
        .filter(|row| row.status != DeviceEnrollmentStatus::Removed);
    let enrolled_secret = match &own {
        Some(row) if row.status == DeviceEnrollmentStatus::Enrolled => {
            Some(decode_enrollment_keys(row)?.encapsulation_secret_key)
        }
        _ => None,
    };
    let unwrap_secret_key = unwrap_secret_key.or(enrolled_secret).ok_or_else(|| {
        SyncError::Protocol(
            "listDevices requires unwrapSecretKeyBase64 or an active enrolled device".to_owned(),
        )
    })?;
    Ok(PreparedRead::Remote(VerifiedRead::DeviceList(Box::new(
        DeviceListReadStep::new(
            &PureRustBulkCrypto,
            DeviceListRead {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                unwrap_secret_key,
                current_device_id: current_device_id.or(own.map(|row| row.device_id)),
            },
        ),
    ))))
}

pub(crate) fn encode_device_list(devices: Vec<UserDeviceSummary>) -> Value {
    let items: Vec<Value> = devices
        .into_iter()
        .map(|d| {
            json_obj! {
                "deviceId": d.device_id,
                "signingKeyFingerprint": d.signing_key_fingerprint,
                "encapsulationKeyFingerprint": d.encapsulation_key_fingerprint,
                "addedAt": d.added_at,
                "label": d.label,
                "descriptor": descriptor_json(d.descriptor.as_ref()),
                "isCurrentDevice": d.is_current_device,
            }
        })
        .collect();
    json_obj! { "devices": items }
}
