//! Seed-phrase recovery device-chain enrollment helper (`device_recovery_enroll`):
//! 3-attempt optimistic concurrency retry loop, active local enrollment adoption,
//! crash-safe pending key persistence, and optional revocation of other devices.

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
    EnrollmentIdentity, EnrollmentRowSpec, MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, RootKeyMaterial,
    build_enrollment_row, commit_device_state_bundle, decode_enrollment_keys,
    is_device_state_conflict,
};
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, GeneratedDeviceKeys,
    author_user_device_state, generate_user_device_keys,
};
use super::device_recovery::SeedPhraseRecoveryOptions;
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

pub(super) struct RecoveryEnrollInput<'a> {
    pub(super) user_id: &'a str,
    pub(super) root_keys: &'a RootKeyMaterial,
    pub(super) options: &'a SeedPhraseRecoveryOptions<'a>,
    pub(super) now_iso: &'a str,
}

pub(super) fn enroll_recovered_device<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    input: &RecoveryEnrollInput<'_>,
) -> Result<EnrolledRecoveryState, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let fresh_device = generate_user_device_keys(rng)?;
    // Each try compares this one with the list. A try stores the next device in its place.
    let installed_id =
        get_user_device_enrollment(storage, &api_origin, input.user_id)?.map(|row| row.device_id);

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let can_retry = attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS;
        if let Some(state) = try_enroll_recovered_device_once(
            storage,
            client,
            crypto,
            rng,
            &RecoveryAttemptCtx {
                api_origin: &api_origin,
                input,
                installed_id: installed_id.as_deref(),
                fresh_device: &fresh_device,
                can_retry,
            },
        )? {
            return Ok(state);
        }
    }
    Err(SyncError::protocol(
        "seed-phrase recovery exceeded maximum conflict retry attempts",
    ))
}

struct RecoveryAttemptCtx<'a> {
    api_origin: &'a str,
    input: &'a RecoveryEnrollInput<'a>,
    installed_id: Option<&'a str>,
    fresh_device: &'a GeneratedDeviceKeys,
    can_retry: bool,
}

fn try_enroll_recovered_device_once<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RecoveryAttemptCtx<'_>,
) -> Result<Option<EnrolledRecoveryState>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let (api_origin, input) = (ctx.api_origin, ctx.input);
    let Some(snap) = fetch_optional_verified_device_chain_unpersisted(
        storage,
        client,
        input.user_id,
        &input.root_keys.signing_public_key,
        &input.root_keys.recovery_public_key,
        input.now_iso,
    )?
    else {
        return Err(SyncError::EmptyDeviceChain);
    };
    if let Some(device_id) = ctx.installed_id.filter(|id| was_removed(&snap, id)) {
        // The caller has to know, also if the write fails.
        if let Some(found) = input.options.found_removed {
            found.set(Some(input.user_id.to_owned()));
        }
        mark_stored_device_removed(storage, api_origin, input.user_id, device_id, input.now_iso)?;
    }
    let stored = get_user_device_enrollment(storage, api_origin, input.user_id)?;
    let prior_secrets: Vec<Zeroizing<[u8; 32]>> = match fetch_and_open_user_device_keys(
        storage,
        client,
        crypto,
        &snap.chain,
        &snap.head_state,
        &input.root_keys.recovery_secret_key,
    ) {
        Ok(rec) => rec.secrets_by_epoch.into_values().collect(),
        Err(err) if ctx.can_retry && is_stale_device_chain_head_key_error(&err) => {
            return Ok(None);
        }
        Err(err) => return Err(err),
    };
    if prior_secrets.is_empty() {
        return Err(SyncError::protocol(
            "verified device chain yielded no user key epochs",
        ));
    }

    if let Some(adopted) = adopt_active_local_device(
        stored.as_ref(),
        &snap,
        &prior_secrets,
        input.options.remove_other_devices,
    )? {
        return Ok(Some(adopted));
    }

    let (device_keys, pending_already_active) =
        choose_recovery_device_keys(stored.as_ref(), &snap, ctx.fresh_device)?;
    let remove_device_ids = collect_devices_to_remove(
        &snap,
        &device_keys.device_id,
        pending_already_active,
        input.options.remove_other_devices,
    );
    if !pending_already_active {
        check_local_enrollment_replaceable(stored.as_ref(), &remove_device_ids)?;
    }

    let mut next_secrets = prior_secrets;
    if !remove_device_ids.is_empty() {
        let mut next = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *next)?;
        next_secrets.push(next);
    }
    let raw_secrets = copy_zeroized_secrets(&next_secrets);
    persist_pending_recovery_row(
        storage,
        ctx,
        stored.as_ref(),
        &snap.checkpoint,
        &device_keys,
        &raw_secrets,
        &remove_device_ids,
    )?;

    commit_recovery_device_state(
        storage,
        client,
        crypto,
        rng,
        device_keys,
        next_secrets,
        &RecoveryCommitInput {
            api_origin,
            input,
            snap: &snap,
            pending_already_active,
            raw_secrets: &raw_secrets,
            remove_device_ids: &remove_device_ids,
            can_retry: ctx.can_retry,
        },
    )
}

fn was_removed(snap: &VerifiedDeviceChainSnapshot, device_id: &str) -> bool {
    let mut devices = snap.chain.devices.iter();
    devices.any(|d| d.device_id == device_id && !d.active)
}

/// Has the record say that `device_id` was removed, unless it is about the next device.
fn mark_stored_device_removed<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(mut row) = get_user_device_enrollment(storage, api_origin, user_id)?
        && row.device_id == device_id
        && row.status != DeviceEnrollmentStatus::Removed
    {
        row.mark_removed(now_iso);
        let _ = save_user_device_enrollment(storage, &row, false)?;
    }
    Ok(())
}

fn collect_devices_to_remove(
    snap: &VerifiedDeviceChainSnapshot,
    device_id: &str,
    pending_already_active: bool,
    remove_other_devices: bool,
) -> Vec<String> {
    if !remove_other_devices {
        return Vec::new();
    }
    snap.chain
        .devices
        .iter()
        .filter(|d| d.active && (!pending_already_active || d.device_id != device_id))
        .map(|d| d.device_id.clone())
        .collect()
}

struct RecoveryCommitInput<'a> {
    api_origin: &'a str,
    input: &'a RecoveryEnrollInput<'a>,
    snap: &'a VerifiedDeviceChainSnapshot,
    pending_already_active: bool,
    raw_secrets: &'a [[u8; 32]],
    remove_device_ids: &'a [String],
    can_retry: bool,
}

fn commit_recovery_device_state<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    device_keys: GeneratedDeviceKeys,
    next_secrets: Vec<Zeroizing<[u8; 32]>>,
    commit: &RecoveryCommitInput<'_>,
) -> Result<Option<EnrolledRecoveryState>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let input = commit.input;
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label: input.options.label,
        descriptor: input.options.descriptor,
    };
    let add_slice: &[AuthoredDeviceSpec<'_>] = if commit.pending_already_active {
        &[]
    } else {
        std::slice::from_ref(&add_spec)
    };
    let remove_refs: Vec<&str> = commit
        .remove_device_ids
        .iter()
        .map(String::as_str)
        .collect();
    let empty_labels = tearleads_core::canonical::StringMap::new();
    let authored = author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            user_id: input.user_id,
            root_signing_public_key: &input.root_keys.signing_public_key,
            root_recovery_public_key: &input.root_keys.recovery_public_key,
            previous: Some(commit.snap.as_previous_context()),
            add_devices: add_slice,
            remove_device_ids: &remove_refs,
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: commit.raw_secrets,
            signer: DeviceStateSigner::Root {
                signing_secret_key: &input.root_keys.signing_secret_key,
            },
            signed_at: input.now_iso,
        },
    )?;
    if !commit.remove_device_ids.is_empty() {
        mark_pending_personal_org_rotation(
            storage,
            commit.api_origin,
            input.user_id,
            i64::from(authored.key_epoch),
            input.now_iso,
        )?;
    }
    match commit_device_state_bundle(storage, client, &authored) {
        Ok(()) => Ok(Some(EnrolledRecoveryState {
            device_keys,
            key_epoch_secrets: next_secrets,
            chain_version: authored.version,
            chain_state_hash: authored.state_hash,
            key_epoch: authored.key_epoch,
            removed_device_count: commit.remove_device_ids.len(),
        })),
        Err(err) if is_device_state_conflict(&err) && commit.can_retry => Ok(None),
        Err(err) => Err(err),
    }
}

fn adopt_active_local_device(
    stored: Option<&UserDeviceEnrollment>,
    snap: &VerifiedDeviceChainSnapshot,
    prior_secrets: &[Zeroizing<[u8; 32]>],
    remove_other_devices: bool,
) -> Result<Option<EnrolledRecoveryState>, SyncError> {
    let Some(row) = stored else {
        return Ok(None);
    };
    if row.status == DeviceEnrollmentStatus::Removed {
        return Ok(None);
    }
    let active_on_chain = snap
        .chain
        .devices
        .iter()
        .any(|d| d.device_id == row.device_id && d.active);
    if !active_on_chain {
        return Ok(None);
    }
    let has_others = snap
        .chain
        .devices
        .iter()
        .any(|d| d.device_id != row.device_id && d.active);
    if remove_other_devices && (row.status == DeviceEnrollmentStatus::Enrolled || has_others) {
        return Ok(None);
    }
    let version = u32::try_from(snap.checkpoint.version)
        .map_err(|_| SyncError::protocol("checkpoint version out of u32 range"))?;
    let key_epoch = u32::try_from(prior_secrets.len().max(1))
        .map_err(|_| SyncError::protocol("key epoch out of u32 range"))?;
    Ok(Some(EnrolledRecoveryState {
        device_keys: decode_enrollment_keys(row)?,
        key_epoch_secrets: prior_secrets.to_vec(),
        chain_version: version,
        chain_state_hash: snap.checkpoint.state_hash.clone(),
        key_epoch,
        removed_device_count: 0,
    }))
}

fn choose_recovery_device_keys(
    stored: Option<&UserDeviceEnrollment>,
    snap: &VerifiedDeviceChainSnapshot,
    fresh: &GeneratedDeviceKeys,
) -> Result<(GeneratedDeviceKeys, bool), SyncError> {
    if let Some(row) = stored
        && row.status == DeviceEnrollmentStatus::Pending
    {
        let is_active = snap
            .chain
            .devices
            .iter()
            .any(|d| d.device_id == row.device_id && d.active);
        return Ok((decode_enrollment_keys(row)?, is_active));
    }
    Ok((fresh.clone(), false))
}

fn check_local_enrollment_replaceable(
    stored: Option<&UserDeviceEnrollment>,
    remove_device_ids: &[String],
) -> Result<(), SyncError> {
    let Some(row) = stored else {
        return Ok(());
    };
    if row.status != DeviceEnrollmentStatus::Enrolled {
        return Ok(());
    }
    if !remove_device_ids.iter().any(|id| id == &row.device_id) {
        return Err(SyncError::Protocol(
            "this install already has an active device enrollment; pass removeOtherDevices or sign in with the active device"
                .to_owned(),
        ));
    }
    Ok(())
}

fn persist_pending_recovery_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &RecoveryAttemptCtx<'_>,
    stored: Option<&UserDeviceEnrollment>,
    checkpoint: &tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint,
    device_keys: &GeneratedDeviceKeys,
    raw_secrets: &[[u8; 32]],
    remove_device_ids: &[String],
) -> Result<(), SyncError> {
    if let Some(prev) = stored
        && prev.status != DeviceEnrollmentStatus::Removed
        && prev.device_id != device_keys.device_id
        && remove_device_ids.iter().any(|id| id == &prev.device_id)
    {
        let mut scrubbed = prev.clone();
        scrubbed.mark_removed(ctx.input.now_iso);
        let _ = save_user_device_enrollment(storage, &scrubbed, false)?;
    }
    let pending = build_enrollment_row(&EnrollmentRowSpec::at_checkpoint(
        EnrollmentIdentity {
            api_origin: ctx.api_origin,
            user_id: ctx.input.user_id,
        },
        DeviceEnrollmentStatus::Pending,
        device_keys,
        raw_secrets,
        checkpoint,
        ctx.input.now_iso,
    ))?;
    let _ = save_user_device_enrollment(storage, &pending, true)?;
    Ok(())
}
