//! What an install has stored about its own device. That decides whether live sync
//! may go on, and who signs a change to the user's devices.

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::auth::device_keys::GeneratedDeviceKeys;
use tearleads_engine::auth::device_management::DeviceMutationActor;
use tearleads_engine::sync::{OwnDeviceFault, SyncError};

use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) type EnrolledDevice = (UserDeviceEnrollment, GeneratedDeviceKeys);

/// What this install has stored about its own device. A row that cannot be read
/// is an error and none of these.
pub(crate) enum StoredDevice {
    /// No device was ever enrolled here.
    Absent,
    /// A first enrollment has begun, and the device may not be on the chain yet.
    Pending,
    /// An enrollment has begun that may take the place of a removed device.
    Replacing,
    Enrolled(Box<EnrolledDevice>),
    Removed,
}

pub(crate) fn read_stored_device<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    user_id: &str,
) -> Result<StoredDevice, SyncError> {
    let Some(row) = get_user_device_enrollment(storage, api_origin, user_id)? else {
        return Ok(StoredDevice::Absent);
    };
    Ok(match row.status {
        // Only a first enrollment starts without a state of the chain.
        DeviceEnrollmentStatus::Pending if row.chain_version == 0 => StoredDevice::Pending,
        DeviceEnrollmentStatus::Pending => StoredDevice::Replacing,
        DeviceEnrollmentStatus::Removed => StoredDevice::Removed,
        DeviceEnrollmentStatus::Enrolled => {
            let keys = decode_enrollment_keys(&row)?;
            StoredDevice::Enrolled(Box::new((row, keys)))
        }
    })
}

/// Who signs a change to the user's devices, or one that follows from it.
pub(crate) enum DeviceChangeSigner<'a> {
    /// The device that is enrolled here.
    Enrolled(Box<EnrolledDevice>),
    /// The key that came with the request, as no device was ever enrolled here.
    Offered(DeviceMutationActor<'a>),
}

impl<'a> DeviceChangeSigner<'a> {
    /// Picks the signer by what is stored, and not by what was `offered`: the page
    /// offers the root key whenever it holds it, also after a removal.
    pub(crate) fn pick<H: EngineHostCallbacks>(
        storage: &mut HostStoragePort<'_, H>,
        api_origin: &str,
        user_id: &str,
        offered: &'a OwnedDeviceActor,
    ) -> Result<Self, OwnDeviceFault> {
        match read_stored_device(storage, api_origin, user_id) {
            Ok(StoredDevice::Enrolled(device)) => Ok(Self::Enrolled(device)),
            Ok(StoredDevice::Absent | StoredDevice::Pending) => offered
                .borrow()
                .map(Self::Offered)
                .ok_or(OwnDeviceFault::NotEnrolled),
            Ok(StoredDevice::Replacing) => Err(OwnDeviceFault::NotEnrolled),
            Ok(StoredDevice::Removed) => Err(OwnDeviceFault::Removed),
            Err(err) => Err(OwnDeviceFault::Unreadable(err.to_string())),
        }
    }

    pub(crate) fn actor(&self) -> DeviceMutationActor<'_> {
        match self {
            Self::Enrolled(device) => DeviceMutationActor::Device {
                device_id: &device.1.device_id,
                signing_secret_key: &device.1.signing_secret_key,
                encapsulation_secret_key: &device.1.encapsulation_secret_key,
            },
            Self::Offered(actor) => *actor,
        }
    }
}
