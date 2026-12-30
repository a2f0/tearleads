//! The device list (`listDevices`): which key opens it, and how the result is
//! encoded.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::auth::device_management::UserDeviceSummary;
use tearleads_engine::auth::{DeviceListRead, DeviceListReadStep};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;

use crate::auth::commands_remote_auth_devices::descriptor_json;
use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::org::commands_verified_read::{PreparedRead, VerifiedRead};

/// Resolves the key that opens the caller's envelope and prepares the listing.
pub(crate) fn prepare_device_list<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: AuthWorkflowSpec,
) -> Result<PreparedRead, SyncError> {
    let AuthWorkflowSpec::ListDevices(list) = spec else {
        return Err(SyncError::Protocol("expected ListDevices spec".to_owned()));
    };
    let crate::auth::commands_remote_auth_parse::ListDevicesSpec {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        unwrap_secret_key,
        current_device_id,
    } = *list;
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
            "listDevices requires an open root identity or an active enrolled device".to_owned(),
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
