//! Root identity pinning (`trusted_user_identity_pins`), server-head checks,
//! and anti-rollback/equivocation verification against
//! `user_device_chain_checkpoints` for [`super::device_chain_read`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint, device_chain_scope,
    get_trusted_user_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};

use crate::sync::{SyncError, hex_lower};

/// Policy governing how [`verify_root_identity_pin`] treats an absent
/// `trusted_user_identity_pins` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RootPinPolicy {
    /// Fail closed unless `(api_origin, user_id)` already has a matching pin
    /// (matching `sync/device_chain.rs` so alternate root keys cannot silently
    /// reset rollback/equivocation protection).
    RequirePinned,
    /// Used exclusively by `finish_device_pairing` on a fresh device before
    /// persisting its pin atomically inside a `SAVEPOINT`: an absent pin is
    /// permitted, while any *existing* pin must still match (refusing equivocation).
    AllowUnpinnedForPairing,
}

/// Validates root ML-DSA-87 + ML-KEM-1024 public keys and upserts a
/// [`IdentityPinProvenance::SelfPin`] row in `trusted_user_identity_pins`.
///
/// # Errors
/// Returns [`SyncError`] on invalid key lengths/encoding or pin equivocation.
pub fn self_pin_root_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    now_iso: &str,
) -> Result<TrustedUserIdentityPin, SyncError> {
    if root_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "root signing public key must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    if root_recovery_public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        || !ml_kem1024_is_valid_public_key(root_recovery_public_key)
    {
        return Err(SyncError::crypto(
            "root recovery public key is not a valid ML-KEM-1024 public key",
        ));
    }
    let pin = TrustedUserIdentityPin {
        identity_trust_domain: api_origin.to_owned(),
        user_id: user_id.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(root_signing_public_key),
        signing_key_fingerprint: hex_lower(&sha256_bytes(root_signing_public_key)),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(root_recovery_public_key),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(root_recovery_public_key)),
        first_seen_at: now_iso.to_owned(),
        provenance: IdentityPinProvenance::SelfPin,
    };
    Ok(upsert_trusted_user_identity_pin(storage, &pin)?)
}

/// The root public keys that this install pinned for a user: the signing key, then
/// the recovery key.
///
/// # Errors
/// Returns an error if storage fails, no trusted identity pin exists for the user, or
/// a pinned public key is not canonical base64.
pub fn pinned_root_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
) -> Result<(Vec<u8>, Vec<u8>), SyncError> {
    let pin = get_trusted_user_identity_pin(storage, api_origin, user_id)?
        .ok_or_else(|| SyncError::protocol("the user has no trusted identity pin"))?;
    decode_canonical_base64(&pin.signing_public_key)
        .zip(decode_canonical_base64(&pin.encapsulation_public_key))
        .ok_or_else(|| SyncError::crypto("pinned root key is not canonical base64"))
}

/// Verifies caller-supplied root key fingerprints against
/// `trusted_user_identity_pins` before reading checkpoints or fetching links.
/// Mirrors `sync/device_chain.rs::verify_root_identity_pin` (`sync/` is kept
/// untouched in this PR to preserve module non-overlap).
pub(super) fn verify_root_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    root_signing_fp: &str,
    root_recovery_fp: &str,
    policy: RootPinPolicy,
) -> Result<(), SyncError> {
    let Some(pin) = get_trusted_user_identity_pin(storage, api_origin, user_id)? else {
        return match policy {
            RootPinPolicy::AllowUnpinnedForPairing => Ok(()),
            RootPinPolicy::RequirePinned => Err(SyncError::Protocol(format!(
                "user root identity for {user_id} is not pinned in trusted_user_identity_pins; pin identity before syncing device chain"
            ))),
        };
    };
    if pin.signing_key_fingerprint != root_signing_fp
        || pin.encapsulation_key_fingerprint != root_recovery_fp
    {
        return Err(RepoError::EquivocationDetected {
            scope: format!("trusted_user_identity_pins:{api_origin}/{user_id}"),
            detail: format!(
                "supplied root keys ({root_signing_fp}:{root_recovery_fp}) disagree with pinned identity ({}:{})",
                pin.signing_key_fingerprint, pin.encapsulation_key_fingerprint
            ),
        }
        .into());
    }
    Ok(())
}

pub(super) fn verify_server_head_agreement(
    server_head_version: Option<u64>,
    server_head_hash: Option<&str>,
    head_version: u64,
    head_hash: &str,
) -> Result<(), SyncError> {
    if let Some(sv) = server_head_version
        && sv != head_version
    {
        return Err(SyncError::Protocol(format!(
            "device-states server head version {sv} disagreed with verified {head_version}"
        )));
    }
    if let Some(sh) = server_head_hash
        && sh != head_hash
    {
        return Err(SyncError::protocol(
            "device-states server head stateHash disagreed with verified head hash",
        ));
    }
    Ok(())
}

pub(super) fn verify_against_stored_checkpoint(
    api_origin: &str,
    user_id: &str,
    stored_cp: Option<&UserDeviceChainCheckpoint>,
    head_ver_i64: i64,
    state_hashes: &[[u8; 32]],
) -> Result<(), SyncError> {
    let Some(cp) = stored_cp else {
        return Ok(());
    };
    let scope = device_chain_scope(api_origin, user_id);
    if head_ver_i64 < cp.version {
        return Err(RepoError::RollbackDetected {
            scope,
            stored_version: cp.version,
            candidate_version: head_ver_i64,
        }
        .into());
    }
    let cp_idx = usize::try_from(cp.version - 1)
        .map_err(|_| SyncError::protocol("stored device chain checkpoint version invalid"))?;
    let observed = state_hashes.get(cp_idx).map(|h| hex_lower(h));
    if observed.as_deref() != Some(cp.state_hash.as_str()) {
        return Err(RepoError::EquivocationDetected {
            scope,
            detail: format!(
                "device chain at version {} forked from stored checkpoint",
                cp.version
            ),
        }
        .into());
    }
    Ok(())
}
