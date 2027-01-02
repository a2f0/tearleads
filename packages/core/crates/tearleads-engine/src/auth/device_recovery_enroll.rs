//! Seed-phrase recovery device-chain enrollment helper (`device_recovery_enroll`):
//! 3-attempt optimistic concurrency retry loop, active local enrollment adoption,
//! crash-safe pending key persistence, and optional revocation of other devices.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    mark_pending_personal_org_rotation, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use zeroize::Zeroizing;

use super::device_chain_read::VerifiedDeviceChainSnapshot;
use super::device_chain_read_step::DeviceChainReadStep;
use super::device_change::{
    EpochSecrets, commit_unless_list_changed, open_epoch_secrets, open_next_epoch,
    retry_while_list_changes,
};
use super::device_enrollment::{RootKeyMaterial, decode_enrollment_keys};
use super::device_enrollment_helpers::enrollment_row;
use super::device_keys::{
    AuthorDeviceStateInput, GeneratedDeviceKeys, author_user_device_state,
    generate_user_device_keys,
};
use super::device_recovery::SeedPhraseRecoveryOptions;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::verified_read::run_verified_read;

pub(super) struct EnrolledRecoveryState {
    pub(super) device_keys: GeneratedDeviceKeys,
    pub(super) key_epoch_secrets: EpochSecrets,
    pub(super) head: UserDeviceChainCheckpoint,
    pub(super) chain_version: u32,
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

    retry_while_list_changes(|can_retry| {
        try_enroll_recovered_device_once(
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
        )
    })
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
    let mut read = DeviceChainReadStep::before_joining(
        input.user_id,
        &input.root_keys.signing_public_key,
        &input.root_keys.recovery_public_key,
    );
    let Some(snap) = run_verified_read(&mut read, storage, client, input.now_iso)? else {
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
    let Some(prior_secrets) = open_epoch_secrets(
        storage,
        client,
        crypto,
        &snap,
        &input.root_keys.recovery_secret_key,
        ctx.can_retry,
    )?
    else {
        return Ok(None);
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
        open_next_epoch(rng, &mut next_secrets)?;
    }
    persist_pending_recovery_row(
        storage,
        ctx,
        stored.as_ref(),
        &snap.checkpoint,
        &device_keys,
        &next_secrets,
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
    remove_device_ids: &'a [String],
    can_retry: bool,
}

fn commit_recovery_device_state<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    device_keys: GeneratedDeviceKeys,
    next_secrets: EpochSecrets,
    commit: &RecoveryCommitInput<'_>,
) -> Result<Option<EnrolledRecoveryState>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let input = commit.input;
    let joining = (!commit.pending_already_active)
        .then(|| device_keys.as_new_device(input.options.label, input.options.descriptor));
    let leaving: Vec<&str> = commit
        .remove_device_ids
        .iter()
        .map(String::as_str)
        .collect();
    let authored = author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            previous: Some(commit.snap.as_previous_context()),
            add_devices: joining.as_slice(),
            remove_device_ids: &leaving,
            key_epoch_secrets: &next_secrets,
            ..AuthorDeviceStateInput::signed_by_root(input.user_id, input.root_keys, input.now_iso)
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
    if !commit_unless_list_changed(storage, client, &authored, commit.can_retry)? {
        return Ok(None);
    }
    Ok(Some(EnrolledRecoveryState {
        head: authored.checkpoint(commit.api_origin, input.now_iso),
        device_keys,
        key_epoch_secrets: next_secrets,
        chain_version: authored.version,
        key_epoch: authored.key_epoch,
        removed_device_count: commit.remove_device_ids.len(),
    }))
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
    if !snap.has_active(&row.device_id) {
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
    let key_epoch = u32::try_from(prior_secrets.len().max(1))
        .map_err(|_| SyncError::protocol("key epoch out of u32 range"))?;
    Ok(Some(EnrolledRecoveryState {
        device_keys: decode_enrollment_keys(row)?,
        key_epoch_secrets: prior_secrets.to_vec(),
        head: snap.checkpoint.clone(),
        chain_version: snap.version()?,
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
        let is_active = snap.has_active(&row.device_id);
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
    newest: &UserDeviceChainCheckpoint,
    device_keys: &GeneratedDeviceKeys,
    secrets: &[Zeroizing<[u8; 32]>],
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
    let status = DeviceEnrollmentStatus::Pending;
    let pending = enrollment_row(newest, status, device_keys, secrets, ctx.input.now_iso)?;
    let _ = save_user_device_enrollment(storage, &pending, true)?;
    Ok(())
}
