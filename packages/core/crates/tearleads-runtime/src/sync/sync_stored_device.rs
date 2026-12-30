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

use crate::auth::commands_remote_auth_parse::OwnedDeviceActor;
use crate::auth::commands_remote_enrollment_precommit::DeviceEnrollmentReplayState;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::commands_remote_rotation_marker::TapePrecommitReplay;
use crate::sync::sync_runtime::WasmSyncRuntime;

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
            Self::Enrolled(device, root_key) => DeviceMutationActor::device(&device.1, *root_key),
            Self::Offered(actor) => *actor,
        }
    }
}

impl WasmSyncRuntime {
    /// Stops live sync, with the keys it holds, if this install may not act any more. A
    /// record that cannot be read says nothing about that.
    pub(crate) fn stop_for(&mut self, fault: &OwnDeviceFault) {
        if !matches!(fault, OwnDeviceFault::Unreadable(_)) {
            self.executor = None;
        }
    }

    /// Stops live sync, with the keys it holds, if it runs for the user whose device was
    /// removed here. That does not wait for a record that says so.
    pub(crate) fn stop_for_removed(&mut self, user_id: &str) {
        if self.engine.config().user_id == user_id {
            self.executor = None;
        }
    }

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
            row.mark_removed(now_iso);
            // Refused for a row that says so already.
            let _ = save_user_device_enrollment(&mut storage, &row, false);
        }
        self.stop_for_removed(user_id);
    }

    /// Keeps the removal that a recovery found, before it sends its next request.
    pub(crate) fn keep_found_removal<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        user_id: &str,
        now_iso: &str,
        replay: &mut TapePrecommitReplay,
    ) {
        replay.found_removal = true;
        let sent = replay.device_enrollment.as_deref();
        if sent.is_none_or(DeviceEnrollmentReplayState::keeps_prior_device) {
            self.remember_own_removal(host, user_id, now_iso);
        } else {
            // The keys of the next device are stored already. The old ones are only in
            // `replay`, which needs them to repeat the first try.
            self.stop_for_removed(user_id);
        }
    }
}
