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

/// Resolves the active enrolled ML-DSA-87 [`PeerClaimSigner`] for `user_id`
/// from the live sync executor or offline SQLite `user_device_enrollments`.
#[inline(never)]
pub(crate) fn resolve_active_peer_claim_signer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    state: &crate::session_state::WasmEngineState,
    user_id: Option<&str>,
) -> Option<tearleads_engine::sync::peer_claim::PeerClaimSigner> {
    if let Some(exec) = state.sync.as_ref().and_then(|rt| rt.executor.as_ref())
        && let Some(signer) =
            tearleads_engine::sync::peer_claim::PeerClaimSigner::from_mutation_author(exec.author())
        && user_id.is_none_or(|uid| uid == signer.user_id)
    {
        return Some(signer);
    }
    let sync = state.sync.as_ref()?;
    let uid = user_id.unwrap_or(sync.engine.config().user_id.as_str());
    if uid.is_empty() {
        return None;
    }
    let row = get_user_device_enrollment(storage, &sync.engine.config().api_origin, uid)
        .ok()
        .flatten()?;
    if row.status != DeviceEnrollmentStatus::Enrolled {
        return None;
    }
    let enrolled =
        tearleads_engine::auth::enrolled_signer::EnrolledSigner::from_enrollment(&row).ok()?;
    tearleads_engine::sync::peer_claim::PeerClaimSigner::from_enrolled_signer(uid, &enrolled)
}

/// Resolves the per-document [`RecordWriter`], deriving HKDF peer IDs when an
/// enrolled ML-DSA-87 public key is supplied.
#[inline(never)]
pub(crate) fn resolve_record_writer_for_signer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    rng: &mut crate::host_bridge::HostRng<'_, H>,
    scope: &tearleads_engine::sync::RecordWriterScope<'_>,
) -> Result<tearleads_engine::sync::RecordWriter, (&'static str, String)> {
    tearleads_engine::sync::resolve_record_writer_for_signer(storage, rng, scope)
        .map_err(crate::cmd_errors::sync_err)
}

/// Persists decrypted device labels and descriptors returned by `listDevices`
/// into the device-local `own_device_labels` SQLite cache.
#[inline(never)]
pub(crate) fn cache_device_list_labels<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    user_id: Option<&str>,
    devices: &[tearleads_engine::auth::device_management::UserDeviceSummary],
    now_iso: &str,
) {
    let Some(uid) = user_id.filter(|s| !s.is_empty()) else {
        return;
    };
    let existing = tearleads_client::repos::own_device_labels::list_own_device_labels(
        storage, api_origin, uid,
    )
    .unwrap_or_default();
    let mut records = Vec::new();
    for d in devices {
        let prev = existing.get(&d.device_id);
        let label = if d.label.is_some() {
            d.label.clone()
        } else if d.label_unreadable {
            prev.and_then(|p| p.label.clone())
        } else {
            None
        };
        let descriptor_json = if let Some(desc) = d.descriptor.as_ref() {
            Some(crate::auth::commands_remote_auth_devices::descriptor_json(Some(desc)).to_string())
        } else if d.descriptor_unreadable {
            prev.and_then(|p| p.descriptor_json.clone())
        } else {
            None
        };
        if label.is_some() || descriptor_json.is_some() {
            records.push(
                tearleads_client::repos::own_device_labels::OwnDeviceLabelRecord {
                    identity_trust_domain: api_origin.to_owned(),
                    user_id: uid.to_owned(),
                    device_id: d.device_id.clone(),
                    label,
                    descriptor_json,
                    updated_at: now_iso.to_owned(),
                },
            );
        }
    }
    let _ = tearleads_client::repos::own_device_labels::replace_own_device_labels(
        storage, api_origin, uid, &records,
    );
}
