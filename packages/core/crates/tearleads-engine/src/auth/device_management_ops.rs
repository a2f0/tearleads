//! Device removal and key-epoch rotation mutations backing [`super::device_management`].

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment, mark_pending_personal_org_rotation,
    save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroizing;

use super::copy_zeroized_secrets;
use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, commit_device_state_bundle, decode_enrollment_keys,
    encode_key_epoch_secrets, is_device_state_conflict,
};
use super::device_keys::{AuthorDeviceStateInput, author_user_device_state};
use super::device_management::{
    DeviceMutationActor, RemoveUserDeviceOutcome, RotateUserDeviceKeyEpochOutcome,
    recover_secrets_for_mutation, require_chain,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;

/// Removes an active device from the verified chain, opening `key_epoch + 1`
/// with a fresh 32-byte secret and `sealedUserKeyring`, durably marking
/// `pending_personal_org_rotations` BEFORE commit when removing another device,
/// and scrubbing local keys if removing the locally enrolled device.
///
/// # Errors
/// Returns [`SyncError`] on invalid target/actor, conflict exhaustion, or HTTP/storage error.
#[allow(clippy::too_many_arguments)]
pub fn remove_user_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    actor: DeviceMutationActor<'_>,
    target_device_id: &str,
    now_iso: &str,
) -> Result<RemoveUserDeviceOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let stored_is_target =
        get_user_device_enrollment(storage, &api_origin, user_id)?.is_some_and(|row| {
            row.status != DeviceEnrollmentStatus::Removed && row.device_id == target_device_id
        });
    let device_removing_itself =
        actor.acting_device_id() == Some(target_device_id) || stored_is_target;

    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let snap = require_chain(
            storage,
            client,
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            now_iso,
        )?;
        let signer = actor.state_signer(&snap.chain, true, false)?;
        let Some(mut secrets) =
            recover_secrets_for_mutation(storage, client, crypto, &snap, actor, attempt)?
        else {
            continue;
        };
        let mut next_secret = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *next_secret)?;
        secrets.push(next_secret);
        let raw = copy_zeroized_secrets(&secrets);
        let empty_labels = tearleads_core::canonical::StringMap::new();
        let authored = author_user_device_state(
            crypto,
            rng,
            &AuthorDeviceStateInput {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                previous: Some(snap.as_previous_context()),
                add_devices: &[],
                remove_device_ids: &[target_device_id],
                update_device_labels: &empty_labels,
                update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
                key_epoch_secrets: &raw,
                signer,
                signed_at: now_iso,
            },
        )?;
        // Marked durably BEFORE `PUT /auth/device-state` (matching
        // `deviceManagement.ts:commitRemovalBundle`) so a crash or lost HTTP
        // response after the server commits still triggers personal-org policy
        // rotation on restart; downstream rotation reconciles against live head.
        if !device_removing_itself {
            mark_pending_personal_org_rotation(
                storage,
                &api_origin,
                user_id,
                i64::from(authored.key_epoch),
                now_iso,
            )?;
        }
        match commit_device_state_bundle(storage, client, &authored) {
            Ok(()) => {
                let scrubbed = persist_chain_head_and_enrollment(
                    storage,
                    &api_origin,
                    user_id,
                    &authored.head_state.root_signing_key_fingerprint,
                    &authored.head_state.root_recovery_key_fingerprint,
                    authored.version,
                    &authored.state_hash,
                    &raw,
                    Some(target_device_id),
                    now_iso,
                )?;
                return Ok(RemoveUserDeviceOutcome {
                    removed_device_id: target_device_id.to_owned(),
                    version: authored.version,
                    key_epoch: authored.key_epoch,
                    state_hash: authored.state_hash,
                    removed_current_device: scrubbed,
                    // A removed device must not retain the new epoch secret that shuts it out.
                    key_epoch_secrets: if device_removing_itself || scrubbed {
                        Vec::new()
                    } else {
                        secrets
                    },
                });
            }
            Err(err)
                if is_device_state_conflict(&err)
                    && attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::protocol(
        "remove device exceeded maximum conflict retry attempts",
    ))
}

/// Rotates the user's encryption key epoch (`key_epoch + 1`) across all currently
/// active devices without adding or removing any device, durably recording
/// `pending_personal_org_rotations` BEFORE commit.
///
/// # Errors
/// Returns [`SyncError`] on headroom refusal, conflict exhaustion, or HTTP/storage error.
#[allow(clippy::too_many_arguments)]
pub fn rotate_user_device_key_epoch<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    actor: DeviceMutationActor<'_>,
    now_iso: &str,
) -> Result<RotateUserDeviceKeyEpochOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let snap = require_chain(
            storage,
            client,
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            now_iso,
        )?;
        let signer = actor.state_signer(&snap.chain, true, false)?;
        let Some(mut secrets) =
            recover_secrets_for_mutation(storage, client, crypto, &snap, actor, attempt)?
        else {
            continue;
        };
        let mut next_secret = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *next_secret)?;
        secrets.push(next_secret);
        let raw = copy_zeroized_secrets(&secrets);
        let empty_labels = tearleads_core::canonical::StringMap::new();
        let authored = author_user_device_state(
            crypto,
            rng,
            &AuthorDeviceStateInput {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                previous: Some(snap.as_previous_context()),
                add_devices: &[],
                remove_device_ids: &[],
                update_device_labels: &empty_labels,
                update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
                key_epoch_secrets: &raw,
                signer,
                signed_at: now_iso,
            },
        )?;
        // Marked durably BEFORE `PUT /auth/device-state` so a crash or lost
        // response after server commit still triggers personal-org rotation.
        mark_pending_personal_org_rotation(
            storage,
            &api_origin,
            user_id,
            i64::from(authored.key_epoch),
            now_iso,
        )?;
        match commit_device_state_bundle(storage, client, &authored) {
            Ok(()) => {
                let _ = persist_chain_head_and_enrollment(
                    storage,
                    &api_origin,
                    user_id,
                    &authored.head_state.root_signing_key_fingerprint,
                    &authored.head_state.root_recovery_key_fingerprint,
                    authored.version,
                    &authored.state_hash,
                    &raw,
                    None,
                    now_iso,
                )?;
                return Ok(RotateUserDeviceKeyEpochOutcome {
                    version: authored.version,
                    key_epoch: authored.key_epoch,
                    state_hash: authored.state_hash,
                    key_epoch_secrets: secrets,
                });
            }
            Err(err)
                if is_device_state_conflict(&err)
                    && attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::protocol(
        "rotate user key epoch exceeded maximum conflict retry attempts",
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_chain_head_and_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
    version: u32,
    state_hash: &str,
    key_epoch_secrets: &[[u8; 32]],
    removed_device_id: Option<&str>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let encoded_secrets = encode_key_epoch_secrets(key_epoch_secrets)?;
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: root_signing_fp.to_owned(),
        root_recovery_key_fingerprint: root_recovery_fp.to_owned(),
        version: i64::from(version),
        state_hash: state_hash.to_owned(),
        updated_at: now_iso.to_owned(),
    };
    let mut inner_err: Option<SyncError> = None;
    let res = run_in_savepoint(storage, "persist_device_chain_head", |tx| {
        let _ = advance_user_device_chain_checkpoint(tx, &checkpoint)?;
        let Some(mut existing) = get_user_device_enrollment(tx, api_origin, user_id)? else {
            return Ok(false);
        };
        // Also if the answer to its enrollment was lost, and it is still pending here.
        if removed_device_id == Some(existing.device_id.as_str())
            && existing.status != DeviceEnrollmentStatus::Removed
        {
            existing.mark_removed(now_iso);
            let _ = save_user_device_enrollment(tx, &existing, false)?;
            return Ok(true);
        }
        if existing.status != DeviceEnrollmentStatus::Enrolled {
            return Ok(false);
        }
        if let Err(err) = decode_enrollment_keys(&existing) {
            inner_err = Some(err);
            return Err(RepoError::Conflict(
                "stored device enrollment keys invalid".to_owned(),
            ));
        }
        existing.key_epoch_secrets.clone_from(&encoded_secrets);
        existing.chain_version = i64::from(version);
        state_hash.clone_into(&mut existing.chain_state_hash);
        now_iso.clone_into(&mut existing.updated_at);
        let _ = save_user_device_enrollment(tx, &existing, false)?;
        Ok(false)
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    Ok(res?)
}
