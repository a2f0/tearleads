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
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceStateBundle, author_user_device_state,
};
use super::device_management::{
    DeviceMutationActor, RemoveUserDeviceOutcome, RotateUserDeviceKeyEpochOutcome,
    recover_secrets_for_mutation, require_chain,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;

/// Inputs for [`remove_user_device`].
#[derive(Clone, Copy)]
pub struct RemoveUserDeviceInput<'a> {
    /// Target user identifier.
    pub user_id: &'a str,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// Signing and unwrapping actor authorizing the removal.
    pub actor: DeviceMutationActor<'a>,
    /// Active device identifier to revoke.
    pub target_device_id: &'a str,
    /// ISO-8601 timestamp for signing and local persistence.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for RemoveUserDeviceInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "RemoveUserDeviceInput {{ user_id: {:?}, target_device_id: {:?}, now_iso: {:?}, .. }}",
            self.user_id, self.target_device_id, self.now_iso
        )
    }
}

struct CommittedKeyEpochRotation {
    authored: AuthoredDeviceStateBundle,
    secrets: Vec<Zeroizing<[u8; 32]>>,
    scrubbed: bool,
}

struct KeyEpochRotationRequest<'a> {
    user_id: &'a str,
    root_signing_public_key: &'a [u8],
    root_recovery_public_key: &'a [u8],
    actor: DeviceMutationActor<'a>,
    remove_device_id: Option<&'a str>,
    mark_pending_org_rotation: bool,
    now_iso: &'a str,
    exhausted_msg: &'static str,
}

fn commit_key_epoch_rotation<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    req: &KeyEpochRotationRequest<'_>,
) -> Result<CommittedKeyEpochRotation, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let remove_ids: &[&str] = req.remove_device_id.as_slice();
    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let snap = require_chain(
            storage,
            client,
            req.user_id,
            req.root_signing_public_key,
            req.root_recovery_public_key,
            req.actor,
            req.now_iso,
        )?;
        let signer = req.actor.state_signer(&snap.chain, true, false)?;
        let Some(mut secrets) =
            recover_secrets_for_mutation(storage, client, crypto, &snap, req.actor, attempt)?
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
                user_id: req.user_id,
                root_signing_public_key: req.root_signing_public_key,
                root_recovery_public_key: req.root_recovery_public_key,
                previous: Some(snap.as_previous_context()),
                add_devices: &[],
                remove_device_ids: remove_ids,
                update_device_labels: &empty_labels,
                update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
                key_epoch_secrets: &raw,
                signer,
                signed_at: req.now_iso,
            },
        )?;
        // Marked durably BEFORE `PUT /auth/device-state` (matching
        // `deviceManagement.ts:commitRemovalBundle`) so a crash or lost HTTP
        // response after the server commits still triggers personal-org policy
        // rotation on restart; downstream rotation reconciles against live head.
        if req.mark_pending_org_rotation {
            mark_pending_personal_org_rotation(
                storage,
                &api_origin,
                req.user_id,
                i64::from(authored.key_epoch),
                req.now_iso,
            )?;
        }
        match commit_device_state_bundle(storage, client, &authored) {
            Ok(()) => {
                let scrubbed = persist_authored_chain_head(
                    storage,
                    &api_origin,
                    req.user_id,
                    &authored,
                    &raw,
                    req.remove_device_id,
                    req.now_iso,
                )?;
                return Ok(CommittedKeyEpochRotation {
                    authored,
                    secrets,
                    scrubbed,
                });
            }
            Err(err)
                if is_device_state_conflict(&err)
                    && attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::protocol(req.exhausted_msg))
}

/// Removes an active device from the verified chain, opening `key_epoch + 1`
/// with a fresh 32-byte secret and `sealedUserKeyring`, durably marking
/// `pending_personal_org_rotations` BEFORE commit when removing another device,
/// and scrubbing local keys if removing the locally enrolled device.
///
/// # Errors
/// Returns [`SyncError`] on invalid target/actor, conflict exhaustion, or HTTP/storage error.
pub fn remove_user_device<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &RemoveUserDeviceInput<'_>,
) -> Result<RemoveUserDeviceOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let stored_is_target = get_user_device_enrollment(storage, &api_origin, input.user_id)?
        .is_some_and(|row| {
            row.status != DeviceEnrollmentStatus::Removed && row.device_id == input.target_device_id
        });
    let device_removing_itself =
        input.actor.acting_device_id() == Some(input.target_device_id) || stored_is_target;
    let committed = commit_key_epoch_rotation(
        storage,
        client,
        crypto,
        rng,
        &KeyEpochRotationRequest {
            user_id: input.user_id,
            root_signing_public_key: input.root_signing_public_key,
            root_recovery_public_key: input.root_recovery_public_key,
            actor: input.actor,
            remove_device_id: Some(input.target_device_id),
            mark_pending_org_rotation: !device_removing_itself,
            now_iso: input.now_iso,
            exhausted_msg: "remove device exceeded maximum conflict retry attempts",
        },
    )?;
    Ok(RemoveUserDeviceOutcome {
        removed_device_id: input.target_device_id.to_owned(),
        version: committed.authored.version,
        key_epoch: committed.authored.key_epoch,
        state_hash: committed.authored.state_hash,
        removed_current_device: committed.scrubbed,
        // A removed device must not retain the new epoch secret that shuts it out.
        key_epoch_secrets: if device_removing_itself || committed.scrubbed {
            Vec::new()
        } else {
            committed.secrets
        },
    })
}

/// Inputs for [`rotate_user_device_key_epoch`].
#[derive(Clone, Copy)]
pub struct RotateUserDeviceKeyEpochInput<'a> {
    /// Target user identifier.
    pub user_id: &'a str,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// Signing and unwrapping actor authorizing the rotation.
    pub actor: DeviceMutationActor<'a>,
    /// ISO-8601 timestamp for signing and local persistence.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for RotateUserDeviceKeyEpochInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "RotateUserDeviceKeyEpochInput {{ user_id: {:?}, now_iso: {:?}, .. }}",
            self.user_id, self.now_iso
        )
    }
}

/// Rotates the user's encryption key epoch (`key_epoch + 1`) across all currently
/// active devices without adding or removing any device, durably recording
/// `pending_personal_org_rotations` BEFORE commit.
///
/// # Errors
/// Returns [`SyncError`] on headroom refusal, conflict exhaustion, or HTTP/storage error.
pub fn rotate_user_device_key_epoch<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &RotateUserDeviceKeyEpochInput<'_>,
) -> Result<RotateUserDeviceKeyEpochOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let committed = commit_key_epoch_rotation(
        storage,
        client,
        crypto,
        rng,
        &KeyEpochRotationRequest {
            user_id: input.user_id,
            root_signing_public_key: input.root_signing_public_key,
            root_recovery_public_key: input.root_recovery_public_key,
            actor: input.actor,
            remove_device_id: None,
            mark_pending_org_rotation: true,
            now_iso: input.now_iso,
            exhausted_msg: "rotate user key epoch exceeded maximum conflict retry attempts",
        },
    )?;
    Ok(RotateUserDeviceKeyEpochOutcome {
        version: committed.authored.version,
        key_epoch: committed.authored.key_epoch,
        state_hash: committed.authored.state_hash,
        key_epoch_secrets: committed.secrets,
    })
}

pub(crate) fn persist_authored_chain_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    authored: &AuthoredDeviceStateBundle,
    key_epoch_secrets: &[[u8; 32]],
    removed_device_id: Option<&str>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    persist_chain_head_and_enrollment(
        storage,
        &ChainHeadPersistInput {
            api_origin,
            user_id,
            root_signing_fp: &authored.head_state.root_signing_key_fingerprint,
            root_recovery_fp: &authored.head_state.root_recovery_key_fingerprint,
            version: authored.version,
            state_hash: &authored.state_hash,
            key_epoch_secrets,
            removed_device_id,
            now_iso,
        },
    )
}

#[derive(Clone, Copy)]
pub(crate) struct ChainHeadPersistInput<'a> {
    pub(crate) api_origin: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) root_signing_fp: &'a str,
    pub(crate) root_recovery_fp: &'a str,
    pub(crate) version: u32,
    pub(crate) state_hash: &'a str,
    pub(crate) key_epoch_secrets: &'a [[u8; 32]],
    pub(crate) removed_device_id: Option<&'a str>,
    pub(crate) now_iso: &'a str,
}

pub(crate) fn persist_chain_head_and_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &ChainHeadPersistInput<'_>,
) -> Result<bool, SyncError> {
    let encoded_secrets = encode_key_epoch_secrets(input.key_epoch_secrets)?;
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: input.api_origin.to_owned(),
        user_id: input.user_id.to_owned(),
        root_signing_key_fingerprint: input.root_signing_fp.to_owned(),
        root_recovery_key_fingerprint: input.root_recovery_fp.to_owned(),
        version: i64::from(input.version),
        state_hash: input.state_hash.to_owned(),
        updated_at: input.now_iso.to_owned(),
    };
    let mut inner_err: Option<SyncError> = None;
    let res = run_in_savepoint(storage, "persist_device_chain_head", |tx| {
        let _ = advance_user_device_chain_checkpoint(tx, &checkpoint)?;
        let Some(mut existing) = get_user_device_enrollment(tx, input.api_origin, input.user_id)?
        else {
            return Ok(false);
        };
        // Also if the answer to its enrollment was lost, and it is still pending here.
        if input.removed_device_id == Some(existing.device_id.as_str())
            && existing.status != DeviceEnrollmentStatus::Removed
        {
            existing.mark_removed(input.now_iso);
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
        existing.chain_version = i64::from(input.version);
        input.state_hash.clone_into(&mut existing.chain_state_hash);
        input.now_iso.clone_into(&mut existing.updated_at);
        let _ = save_user_device_enrollment(tx, &existing, false)?;
        Ok(false)
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    Ok(res?)
}
