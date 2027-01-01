//! A principal's ML-KEM-1024 key, wrapped for its members: wrapping and unwrapping it,
//! and which members have a newer key than the one it is wrapped for.

use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{StringSet, compare_canonical_strings, sort_stable_by};
use tearleads_core::envelope::dek::{DekRecipient, WrappedDekRef, unwrap_dek, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ML_KEM1024_PUBLIC_KEY_BYTES, ML_KEM1024_SECRET_KEY_BYTES};
use zeroize::Zeroizing;

use super::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalMemberEnvelope,
    PrincipalProjectionEntry,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower, is_sha256_hex};

const ML_KEM1024_PK_OFFSET_IN_SK: usize = 1536;

/// Wraps a principal's ML-KEM-1024 secret key for all target members, sorted by `userId`.
///
/// `members` are the entries of the policy that carries the key. They may name more
/// users than `targets`.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] for a target that `checkpoints` is past,
/// [`SyncError::Protocol`] for one that this device has not verified,
/// [`SyncError::Keying`] for one whose devices belong to another identity than its
/// entry commits to, and [`SyncError::Crypto`] or [`SyncError::Port`] if wrapping
/// or RNG fails.
pub fn wrap_principal_secret_for_members<R: RngPort + ?Sized>(
    rng: &mut R,
    principal_secret_key: &[u8],
    members: &[PrincipalProjectionEntry],
    targets: &[MemberEncryptionTarget],
    checkpoints: &RecipientCheckpoints,
) -> Result<Vec<PrincipalMemberEnvelope>, SyncError> {
    if principal_secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "principal secret key must be {ML_KEM1024_SECRET_KEY_BYTES} bytes"
        )));
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let mut ordered: Vec<&MemberEncryptionTarget> = targets.iter().collect();
    sort_stable_by(&mut ordered, |a, b| {
        compare_canonical_strings(&a.user_id, &b.user_id)
    });
    let mut seeds = Vec::with_capacity(ordered.len());
    let mut seen_users = StringSet::new();
    for target in &ordered {
        if !seen_users.insert_str(target.user_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "duplicate member encryption target '{}'",
                target.user_id
            )));
        }
        if target.user_key_epoch < 1 || !is_sha256_hex(&target.user_device_state_hash) {
            return Err(SyncError::protocol(
                "invalid member encryption target epoch or device state hash",
            ));
        }
        let member = members
            .iter()
            .find(|member| member.user_id == target.user_id)
            .ok_or_else(|| {
                SyncError::protocol("a key can only be wrapped for a member of the policy")
            })?;
        checkpoints.check_member(member, &target.user_device_state_hash)?;
        let mut seed = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *seed)?;
        seeds.push(seed);
    }
    let recipients: Vec<DekRecipient<'_>> = ordered
        .iter()
        .zip(&seeds)
        .map(|(t, s)| DekRecipient {
            public_key: &t.public_key,
            encapsulation_seed: &**s,
        })
        .collect();
    let wrapped = wrap_dek(principal_secret_key, &recipients)
        .map_err(|e| SyncError::Crypto(format!("failed to wrap principal secret key: {e}")))?;
    Ok(ordered
        .into_iter()
        .zip(wrapped)
        .map(|(t, w)| PrincipalMemberEnvelope {
            user_id: t.user_id.clone(),
            user_device_state_hash: t.user_device_state_hash.clone(),
            user_key_epoch: t.user_key_epoch,
            member_key_fingerprint: w.key_fingerprint,
            kem_cipher_text: encode_canonical_base64(&w.kem_ciphertext),
            wrapped_key: encode_canonical_base64(&w.wrapped_key),
        })
        .collect())
}

/// Unwraps a principal's ML-KEM-1024 secret key from `envelopes` using
/// `member_secret_key` and verifies its embedded public key matches
/// `expected_public_key_b64`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if decryption fails or keys mismatch.
pub fn unwrap_principal_secret_with_key(
    envelopes: &[PrincipalMemberEnvelope],
    member_secret_key: &[u8],
    expected_public_key_b64: &str,
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let mut decoded = Vec::with_capacity(envelopes.len());
    for env in envelopes {
        let ct = decode_canonical_base64(&env.kem_cipher_text)
            .ok_or_else(|| SyncError::crypto("invalid base64 in envelope kemCipherText"))?;
        let wk = decode_canonical_base64(&env.wrapped_key)
            .ok_or_else(|| SyncError::crypto("invalid base64 in envelope wrappedKey"))?;
        decoded.push((env.member_key_fingerprint.as_str(), ct, wk));
    }
    let refs: Vec<WrappedDekRef<'_>> = decoded
        .iter()
        .map(|(fp, ct, wk)| WrappedDekRef {
            key_fingerprint: fp,
            kem_ciphertext: ct,
            wrapped_key: wk,
        })
        .collect();
    let secret = unwrap_dek(refs, member_secret_key)
        .map_err(|e| SyncError::Crypto(format!("failed to unwrap principal secret key: {e}")))?;
    if !principal_secret_matches_public_key(&secret, expected_public_key_b64) {
        return Err(SyncError::Crypto(
            "unwrapped principal secret key does not match signed encapsulationPublicKey"
                .to_owned(),
        ));
    }
    Ok(secret)
}

fn principal_secret_matches_public_key(secret_key: &[u8], expected_public_key_b64: &str) -> bool {
    if secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES {
        return false;
    }
    let Some(expected_pk) = decode_canonical_base64(expected_public_key_b64) else {
        return false;
    };
    secret_key
        .get(ML_KEM1024_PK_OFFSET_IN_SK..ML_KEM1024_PK_OFFSET_IN_SK + ML_KEM1024_PUBLIC_KEY_BYTES)
        .is_some_and(|pk| pk == expected_pk.as_slice())
}

/// The members of `group` whose own key has changed since the group's key was
/// wrapped for them. Removing a device changes it, and the removed device can open
/// the group's key until the group gets a new one. For an organization's directory
/// the members are its admins.
///
/// `targets` are the members' keys that the caller has read. A member without one
/// is compared by the devices that the group's key was wrapped for.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] for a member whose devices this device has
/// followed further than that. Their key has to be read again to tell.
pub(crate) fn members_with_an_older_key<'a>(
    group: &'a CurrentPrincipalPolicySnapshot,
    targets: &[MemberEncryptionTarget],
    checkpoints: &RecipientCheckpoints,
) -> Result<Vec<&'a str>, SyncError> {
    let mut outdated = Vec::new();
    for envelope in &group.member_envelopes {
        let target = targets.iter().find(|t| t.user_id == envelope.user_id);
        let devices = target.map_or(&envelope.user_device_state_hash, |t| {
            &t.user_device_state_hash
        });
        checkpoints.check_user(&envelope.user_id, devices)?;
        if target.is_some_and(|t| {
            t.user_key_epoch != envelope.user_key_epoch
                || hex_lower(&sha256_bytes(&t.public_key)) != envelope.member_key_fingerprint
        }) {
            outdated.push(envelope.user_id.as_str());
        }
    }
    Ok(outdated)
}
