//! What an install has stored about its own device. That decides whether live sync
//! may go on, and who signs a change to the user's devices.

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::{RootKeyMaterial, decode_enrollment_keys};
use tearleads_engine::auth::device_keys::GeneratedDeviceKeys;
use tearleads_engine::auth::device_management::DeviceMutationActor;
use tearleads_engine::sync::{OwnDeviceFault, SyncError};

use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::commands_sync_creds::refresh_live_executor_enrollment_keys;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) type EnrolledDevice = (UserDeviceEnrollment, GeneratedDeviceKeys);

/// Whether this install may act for its user, and as whom: as the device that is
/// enrolled here, or with the root key (`None`) where none ever was.
pub(crate) fn own_device<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    user_id: &str,
) -> Result<Option<EnrolledDevice>, OwnDeviceFault> {
    let unreadable = |err: SyncError| OwnDeviceFault::Unreadable(err.to_string());
    let stored = get_user_device_enrollment(storage, api_origin, user_id);
    let Some(row) = stored.map_err(|err| unreadable(err.into()))? else {
        return Ok(None);
    };
    match row.status {
        DeviceEnrollmentStatus::Enrolled => {
            let keys = decode_enrollment_keys(&row).map_err(unreadable)?;
            Ok(Some((row, keys)))
        }
        // Only a first enrollment starts without a state of the chain. Any other may
        // take the place of a removed device.
        DeviceEnrollmentStatus::Pending if row.chain_version == 0 => Ok(None),
        DeviceEnrollmentStatus::Pending => Err(OwnDeviceFault::NotEnrolled),
        DeviceEnrollmentStatus::Removed => Err(OwnDeviceFault::Removed {
            user_id: row.user_id,
        }),
    }
}

/// Who signs a change to the user's devices, or one that follows from it.
pub(crate) enum DeviceChangeSigner<'a> {
    /// The device that is enrolled here, and the root key if the page offered it.
    Enrolled(Box<EnrolledDevice>, Option<&'a RootKeyMaterial>),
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
        match (own_device(storage, api_origin, user_id)?, offered) {
            (Some(device), OwnedDeviceActor::Root(root)) => {
                Ok(Self::Enrolled(Box::new(device), Some(root)))
            }
            (Some(device), _) => Ok(Self::Enrolled(Box::new(device), None)),
            (None, _) => offered
                .borrow()
                .map(Self::Offered)
                .ok_or(OwnDeviceFault::NotEnrolled),
        }
    }

    pub(crate) fn actor(&self) -> DeviceMutationActor<'_> {
        match self {
            Self::Enrolled(device, root_key) => DeviceMutationActor::Device {
                device_id: &device.1.device_id,
                signing_secret_key: &device.1.signing_secret_key,
                encapsulation_secret_key: &device.1.encapsulation_secret_key,
                root_key: *root_key,
            },
            Self::Offered(actor) => *actor,
        }
    }
}

impl WasmSyncRuntime {
    /// Keeps what a workflow found out before it failed, which undid its writes: the
    /// user's devices no longer list this one. Live sync stops with it.
    pub(crate) fn remember_own_removal<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        user_id: &str,
        now_iso: &str,
    ) {
        let mut storage = HostStoragePort::new(host);
        let api_origin = &self.engine.config().api_origin;
        let stored = get_user_device_enrollment(&mut storage, api_origin, user_id);
        if let Ok(Some(mut row)) = stored {
            row.status = DeviceEnrollmentStatus::Removed;
            now_iso.clone_into(&mut row.updated_at);
            // Refused for a row that says so already.
            let _ = save_user_device_enrollment(&mut storage, &row, false);
        }
        refresh_live_executor_enrollment_keys(host, self);
    }
}
