//! Founding device registration (genesis v1) for [`crate::app_device::AppDevice`].

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::auth::device_enrollment::{
    commit_device_state_bundle, encode_key_epoch_secrets, self_pin_root_identity,
};
use tearleads_engine::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, author_user_device_state,
    generate_user_device_keys,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::http::SyncHttpClient;
use zeroize::Zeroizing;

use crate::app_device::AppUser;
use crate::error::SimError;
use crate::server_http::SIM_API_ORIGIN;

/// Commits genesis (v1) of `user`'s device chain and records the founding
/// device's self-pin, checkpoint, and `Enrolled` row in `db`, mirroring
/// production `POST /auth/register`.
pub(crate) fn register_genesis_device<S, H, K, R>(
    db: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    user: &AppUser,
    device_name: &str,
    now_iso: &str,
) -> Result<(), SimError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let device_keys = generate_user_device_keys(rng)?;
    let mut epoch1_secret = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *epoch1_secret)?;
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label: Some(device_name),
        descriptor: None,
    };
    let empty_labels = tearleads_core::canonical::StringMap::new();
    let authored = author_user_device_state(
        &PureRustBulkCrypto,
        rng,
        &AuthorDeviceStateInput {
            user_id: &user.user_id,
            root_signing_public_key: &user.root_keys.signing_public_key,
            root_recovery_public_key: &user.root_keys.recovery_public_key,
            previous: None,
            add_devices: &[add_spec],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: &[*epoch1_secret],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &user.root_keys.signing_secret_key,
            },
            signed_at: now_iso,
        },
    )?;
    commit_device_state_bundle(client, &authored)?;
    let _ = self_pin_root_identity(
        db,
        SIM_API_ORIGIN,
        &user.user_id,
        &user.root_keys.signing_public_key,
        &user.root_keys.recovery_public_key,
        now_iso,
    )?;
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: SIM_API_ORIGIN.to_owned(),
        user_id: user.user_id.clone(),
        root_signing_key_fingerprint: authored.head_state.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: authored.head_state.root_recovery_key_fingerprint.clone(),
        version: i64::from(authored.version),
        state_hash: authored.state_hash.clone(),
        updated_at: now_iso.to_owned(),
    };
    let _ = advance_user_device_chain_checkpoint(db, &checkpoint)?;
    let row = UserDeviceEnrollment {
        identity_trust_domain: SIM_API_ORIGIN.to_owned(),
        user_id: user.user_id.clone(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: device_keys.device_id,
        signing_public_key: encode_canonical_base64(&device_keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&device_keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&device_keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&device_keys.encapsulation_secret_key),
        key_epoch_secrets: encode_key_epoch_secrets(&[*epoch1_secret])?,
        chain_version: i64::from(authored.version),
        chain_state_hash: authored.state_hash,
        updated_at: now_iso.to_owned(),
    };
    let _ = save_user_device_enrollment(db, &row, false)?;
    Ok(())
}
