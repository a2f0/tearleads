//! The device that this install has stored for the account sync runs as.

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::auth::device_keys::GeneratedDeviceKeys;
use tearleads_engine::sync::coordinator::SyncEngineConfig;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) type EnrolledDevice = (UserDeviceEnrollment, GeneratedDeviceKeys);

/// What this install has stored about its own device. A row that cannot be read
/// is an error and none of these.
pub(crate) enum StoredDevice {
    /// No device was ever enrolled here.
    Absent,
    /// An enrollment has begun, and the device may not be on the chain yet.
    Pending,
    Enrolled(Box<EnrolledDevice>),
    Removed,
}

pub(crate) fn read_stored_device<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    cfg: &SyncEngineConfig,
) -> Result<StoredDevice, (&'static str, String)> {
    let Some(row) = get_user_device_enrollment(storage, &cfg.api_origin, &cfg.user_id)
        .map_err(crate::cmd_errors::repo_err)?
    else {
        return Ok(StoredDevice::Absent);
    };
    Ok(match row.status {
        DeviceEnrollmentStatus::Pending => StoredDevice::Pending,
        DeviceEnrollmentStatus::Removed => StoredDevice::Removed,
        DeviceEnrollmentStatus::Enrolled => {
            let keys = decode_enrollment_keys(&row).map_err(crate::cmd_errors::sync_err)?;
            StoredDevice::Enrolled(Box::new((row, keys)))
        }
    })
}
