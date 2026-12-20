//! Signers that a policy history page needs and the caller did not supply.

use std::collections::{BTreeSet, VecDeque};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;

use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::device_chain_step::DeviceChainTarget;
use crate::sync::hex_lower;
use crate::sync::principal_sync::PrincipalPolicySignerKey;

/// Adds the pinned root key of every user who signed one of `entries` with it.
/// An entry names only the key's fingerprint, so a key that is not pinned for
/// its user stays unknown.
pub(super) fn add_pinned_root_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    entries: &[Value],
    signers: &mut Vec<PrincipalPolicySignerKey>,
) {
    for state in entries.iter().filter_map(|entry| entry.get("state")) {
        let text = |field| state.get(field).and_then(Value::as_str);
        let (Some(user_id), Some(device_id), Some(fingerprint)) = (
            text("signerUserId"),
            text("signerDeviceId"),
            text("signerUserKeyFingerprint"),
        ) else {
            continue;
        };
        if !matches!(parse_artifact_signer(device_id), ArtifactSigner::Root)
            || knows_signer(signers, user_id, fingerprint)
        {
            continue;
        }
        if let Some(target) = pinned_chain_target(storage, api_origin, user_id)
            && hex_lower(&sha256_bytes(&target.root_signing_public_key)) == fingerprint
        {
            signers.push(PrincipalPolicySignerKey {
                user_id: user_id.to_owned(),
                signing_key_fingerprint: fingerprint.to_owned(),
                signing_public_key: target.root_signing_public_key,
            });
        }
    }
}

fn knows_signer(signers: &[PrincipalPolicySignerKey], user_id: &str, fingerprint: &str) -> bool {
    signers
        .iter()
        .any(|s| s.user_id == user_id && s.signing_key_fingerprint == fingerprint)
}

/// Users whose device keys `entries` need and no known signer supplies.
pub(super) fn missing_device_signers(
    entries: &[Value],
    signers: &[PrincipalPolicySignerKey],
    warmed_users: &BTreeSet<String>,
) -> VecDeque<String> {
    let mut missing = BTreeSet::new();
    for state in entries.iter().filter_map(|entry| entry.get("state")) {
        let (Some(uid), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            continue;
        };
        if !warmed_users.contains(uid) && !knows_signer(signers, uid, fp) {
            let _ = missing.insert(uid.to_owned());
        }
    }
    missing.into_iter().collect()
}

/// Whether nobody who signed one of `entries` with a key that `signers` lacks is
/// pinned here. This install cannot check their signatures then, which is no
/// evidence against the server. A pinned user's chain without the key is.
pub(super) fn lacks_only_unpinned_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    entries: &[Value],
    signers: &[PrincipalPolicySignerKey],
) -> bool {
    let unknown = missing_device_signers(entries, signers, &BTreeSet::new());
    !unknown.is_empty()
        && unknown.iter().all(|user_id| {
            let pin = get_trusted_user_identity_pin(storage, api_origin, user_id);
            matches!(pin, Ok(None))
        })
}

pub(super) fn pinned_chain_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
) -> Option<DeviceChainTarget> {
    let pin = get_trusted_user_identity_pin(storage, api_origin, user_id).ok()??;
    Some(DeviceChainTarget {
        user_id: user_id.to_owned(),
        root_signing_public_key: decode_canonical_base64(&pin.signing_public_key)?,
        root_recovery_public_key: decode_canonical_base64(&pin.encapsulation_public_key)?,
        starting_chain: None,
    })
}

pub(super) fn add_device_signers(
    signers: &mut Vec<PrincipalPolicySignerKey>,
    user_id: &str,
    synced: &SyncedUserDeviceChain,
) {
    for device in &synced.chain.devices {
        if let HeldSigningKey::Bytes(ref public_key) = device.signing_public_key
            && !knows_signer(signers, user_id, &device.signing_key_fingerprint)
        {
            signers.push(PrincipalPolicySignerKey {
                user_id: user_id.to_owned(),
                signing_key_fingerprint: device.signing_key_fingerprint.clone(),
                signing_public_key: public_key.clone(),
            });
        }
    }
}
