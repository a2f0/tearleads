//! Seed-phrase recovery device-chain enrollment helper (`device_recovery_enroll`):
//! 3-attempt optimistic concurrency retry loop, active local enrollment adoption,
//! crash-safe pending key persistence, and optional revocation of other devices.

use std::collections::BTreeMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    mark_pending_personal_org_rotation, save_user_device_enrollment,
};
use zeroize::Zeroizing;

use super::copy_zeroized_secrets;
use super::device_chain_read::{
    VerifiedDeviceChainSnapshot, fetch_optional_verified_device_chain_unpersisted,
};
use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, RootKeyMaterial, build_enrollment_row,
    commit_device_state_bundle, decode_enrollment_keys, is_device_state_conflict,
};
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, GeneratedDeviceKeys,
    UserDeviceDescriptor, author_user_device_state, generate_user_device_keys,
};
use super::is_stale_device_chain_head_key_error;
use crate::sync::SyncError;
use crate::sync::device_chain::fetch_and_open_user_device_keys;
use crate::sync::http::SyncHttpClient;

pub(super) struct EnrolledRecoveryState {
    pub(super) device_keys: GeneratedDeviceKeys,
    pub(super) key_epoch_secrets: Vec<Zeroizing<[u8; 32]>>,
    pub(super) chain_version: u32,
    pub(super) chain_state_hash: String,
    pub(super) key_epoch: u32,
    pub(super) removed_device_count: usize,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn enroll_recovered_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    label: Option<&str>,
    descriptor: Option<&UserDeviceDescriptor>,
    remove_other_devices: bool,
    now_iso: &str,
) -> Result<EnrolledRecoveryState, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let fresh_device = generate_user_device_keys(rng)?;

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let can_retry = attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS;
        if let Some(state) = try_enroll_recovered_device_once(
            storage,
            client,
            crypto,
            rng,
            &api_origin,
            user_id,
            root_keys,
            &fresh_device,
            label,
            descriptor,
            remove_other_devices,
            now_iso,
            can_retry,
        )? {
            return Ok(state);
        }
    }
    Err(SyncError::Protocol(
        "seed-phrase recovery exceeded maximum conflict retry attempts".to_owned(),
    ))
}

#[allow(clippy::too_many_arguments)]
fn try_enroll_recovered_device_once<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    api_origin: &str,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    fresh_device: &GeneratedDeviceKeys,
    label: Option<&str>,
    descriptor: Option<&UserDeviceDescriptor>,
    remove_other_devices: bool,
    now_iso: &str,
    can_retry: bool,
) -> Result<Option<EnrolledRecoveryState>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let snap = fetch_optional_verified_device_chain_unpersisted(
        storage,
        client,
        user_id,
        &root_keys.signing_public_key,
        &root_keys.recovery_public_key,
        now_iso,
    )?;
    let prior_secrets = match snap.as_ref() {
        None => Vec::new(),
        Some(s) => match fetch_and_open_user_device_keys(
            client,
            crypto,
            &s.chain,
            &s.head_state,
            &root_keys.recovery_secret_key,
        ) {
            Ok(rec) => rec.secrets_by_epoch.into_values().collect(),
            Err(err) if can_retry && is_stale_device_chain_head_key_error(&err) => {
                return Ok(None);
            }
            Err(err) => return Err(err),
        },
    };

    let stored = get_user_device_enrollment(storage, api_origin, user_id)?;
    if let Some(adopted) = adopt_active_local_device(
        stored.as_ref(),
        snap.as_ref(),
        &prior_secrets,
        remove_other_devices,
    )? {
        return Ok(Some(adopted));
    }

    let (device_keys, pending_already_active) =
        choose_recovery_device_keys(stored.as_ref(), snap.as_ref(), fresh_device)?;
    let remove_device_ids = collect_devices_to_remove(
        snap.as_ref(),
        &device_keys.device_id,
        pending_already_active,
        remove_other_devices,
    );
    if !pending_already_active {
        check_local_enrollment_replaceable(stored.as_ref(), snap.as_ref(), &remove_device_ids)?;
    }

    let mut next_secrets = prior_secrets;
    if next_secrets.is_empty() || !remove_device_ids.is_empty() {
        let mut next = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *next)?;
        next_secrets.push(next);
    }
    let raw_secrets = copy_zeroized_secrets(&next_secrets);
    persist_pending_recovery_row(
        storage,
        api_origin,
        user_id,
        stored.as_ref(),
        snap.as_ref(),
        &device_keys,
        &raw_secrets,
        &remove_device_ids,
        now_iso,
    )?;

    commit_recovery_device_state(
        storage,
        client,
        crypto,
        rng,
        api_origin,
        user_id,
        root_keys,
        snap.as_ref(),
        device_keys,
        pending_already_active,
        label,
        descriptor,
        next_secrets,
        &raw_secrets,
        &remove_device_ids,
        now_iso,
        can_retry,
    )
}

fn collect_devices_to_remove(
    snap: Option<&VerifiedDeviceChainSnapshot>,
    device_id: &str,
    pending_already_active: bool,
    remove_other_devices: bool,
) -> Vec<String> {
    if !remove_other_devices {
        return Vec::new();
    }
    snap.map(|s| {
        s.chain
            .devices
            .iter()
            .filter(|d| d.active && (!pending_already_active || d.device_id != device_id))
            .map(|d| d.device_id.clone())
            .collect()
    })
    .unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
fn commit_recovery_device_state<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    api_origin: &str,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    snap: Option<&VerifiedDeviceChainSnapshot>,
    device_keys: GeneratedDeviceKeys,
    pending_already_active: bool,
    label: Option<&str>,
    descriptor: Option<&UserDeviceDescriptor>,
    next_secrets: Vec<Zeroizing<[u8; 32]>>,
    raw_secrets: &[[u8; 32]],
    remove_device_ids: &[String],
    now_iso: &str,
    can_retry: bool,
) -> Result<Option<EnrolledRecoveryState>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label,
        descriptor,
    };
    let add_slice: &[AuthoredDeviceSpec<'_>] = if pending_already_active {
        &[]
    } else {
        std::slice::from_ref(&add_spec)
    };
    let remove_refs: Vec<&str> = remove_device_ids.iter().map(String::as_str).collect();
    let empty_labels = BTreeMap::new();
    let authored = author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            user_id,
            root_signing_public_key: &root_keys.signing_public_key,
            root_recovery_public_key: &root_keys.recovery_public_key,
            previous: snap.map(VerifiedDeviceChainSnapshot::as_previous_context),
            add_devices: add_slice,
            remove_device_ids: &remove_refs,
            update_device_labels: &empty_labels,
            update_device_descriptors: &BTreeMap::new(),
            key_epoch_secrets: raw_secrets,
            signer: DeviceStateSigner::Root {
                signing_secret_key: &root_keys.signing_secret_key,
            },
            signed_at: now_iso,
        },
    )?;
    if !remove_device_ids.is_empty() {
        mark_pending_personal_org_rotation(
            storage,
            api_origin,
            user_id,
            i64::from(authored.key_epoch),
            now_iso,
        )?;
    }
    match commit_device_state_bundle(client, &authored) {
        Ok(()) => Ok(Some(EnrolledRecoveryState {
            device_keys,
            key_epoch_secrets: next_secrets,
            chain_version: authored.version,
            chain_state_hash: authored.state_hash,
            key_epoch: authored.key_epoch,
            removed_device_count: remove_device_ids.len(),
        })),
        Err(err) if is_device_state_conflict(&err) && can_retry => Ok(None),
        Err(err) => Err(err),
    }
}

fn adopt_active_local_device(
    stored: Option<&UserDeviceEnrollment>,
    snap: Option<&VerifiedDeviceChainSnapshot>,
    prior_secrets: &[Zeroizing<[u8; 32]>],
    remove_other_devices: bool,
) -> Result<Option<EnrolledRecoveryState>, SyncError> {
    let (Some(row), Some(s)) = (stored, snap) else {
        return Ok(None);
    };
    if row.status == DeviceEnrollmentStatus::Removed {
        return Ok(None);
    }
    let active_on_chain = s
        .chain
        .devices
        .iter()
        .any(|d| d.device_id == row.device_id && d.active);
    if !active_on_chain {
        return Ok(None);
    }
    let has_others = s
        .chain
        .devices
        .iter()
        .any(|d| d.device_id != row.device_id && d.active);
    if remove_other_devices && (row.status == DeviceEnrollmentStatus::Enrolled || has_others) {
        return Ok(None);
    }
    let version = u32::try_from(s.checkpoint.version)
        .map_err(|_| SyncError::Protocol("checkpoint version out of u32 range".to_owned()))?;
    let key_epoch = u32::try_from(prior_secrets.len().max(1))
        .map_err(|_| SyncError::Protocol("key epoch out of u32 range".to_owned()))?;
    Ok(Some(EnrolledRecoveryState {
        device_keys: decode_enrollment_keys(row)?,
        key_epoch_secrets: prior_secrets.to_vec(),
        chain_version: version,
        chain_state_hash: s.checkpoint.state_hash.clone(),
        key_epoch,
        removed_device_count: 0,
    }))
}

fn choose_recovery_device_keys(
    stored: Option<&UserDeviceEnrollment>,
    snap: Option<&VerifiedDeviceChainSnapshot>,
    fresh: &GeneratedDeviceKeys,
) -> Result<(GeneratedDeviceKeys, bool), SyncError> {
    if let Some(row) = stored
        && row.status == DeviceEnrollmentStatus::Pending
    {
        let on_chain = snap.and_then(|s| {
            s.chain
                .devices
                .iter()
                .find(|d| d.device_id == row.device_id)
        });
        if let Some(entry) = on_chain {
            if entry.active {
                return Ok((decode_enrollment_keys(row)?, true));
            }
            return Ok((fresh.clone(), false));
        }
        return Ok((decode_enrollment_keys(row)?, false));
    }
    Ok((fresh.clone(), false))
}

fn check_local_enrollment_replaceable(
    stored: Option<&UserDeviceEnrollment>,
    snap: Option<&VerifiedDeviceChainSnapshot>,
    remove_device_ids: &[String],
) -> Result<(), SyncError> {
    let Some(row) = stored else {
        return Ok(());
    };
    if row.status == DeviceEnrollmentStatus::Removed {
        return Ok(());
    }
    let already_removed = snap.is_some_and(|s| {
        s.chain
            .devices
            .iter()
            .any(|d| d.device_id == row.device_id && !d.active)
    });
    if !already_removed && !remove_device_ids.iter().any(|id| id == &row.device_id) {
        return Err(SyncError::Protocol(
            "this install already has an active device enrollment; pass removeOtherDevices or sign in with the active device"
                .to_owned(),
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn persist_pending_recovery_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    stored: Option<&UserDeviceEnrollment>,
    snap: Option<&VerifiedDeviceChainSnapshot>,
    device_keys: &GeneratedDeviceKeys,
    raw_secrets: &[[u8; 32]],
    remove_device_ids: &[String],
    now_iso: &str,
) -> Result<(), SyncError> {
    let (cp_ver, cp_hash) = snap.map_or((0_i64, ""), |s| {
        (s.checkpoint.version, s.checkpoint.state_hash.as_str())
    });
    if let Some(prev) = stored
        && prev.status != DeviceEnrollmentStatus::Removed
        && prev.device_id != device_keys.device_id
    {
        let being_replaced = snap.is_some_and(|s| {
            s.chain
                .devices
                .iter()
                .any(|d| d.device_id == prev.device_id && !d.active)
        }) || remove_device_ids.iter().any(|id| id == &prev.device_id);
        if being_replaced {
            let mut scrubbed = prev.clone();
            scrubbed.status = DeviceEnrollmentStatus::Removed;
            now_iso.clone_into(&mut scrubbed.updated_at);
            let _ = save_user_device_enrollment(storage, &scrubbed, false)?;
        }
    }
    let pending = build_enrollment_row(
        api_origin,
        user_id,
        DeviceEnrollmentStatus::Pending,
        device_keys,
        raw_secrets,
        cp_ver,
        cp_hash,
        now_iso,
    )?;
    let _ = save_user_device_enrollment(storage, &pending, true)?;
    Ok(())
}
