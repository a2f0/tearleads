//! Device signers that a policy history page needs and the caller did not supply.

use std::collections::{BTreeSet, VecDeque};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;

use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::device_chain_step::DeviceChainTarget;
use crate::sync::principal_sync::PrincipalPolicySignerKey;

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
        let known = warmed_users.contains(uid)
            || signers
                .iter()
                .any(|s| s.user_id == uid && s.signing_key_fingerprint == fp);
        if !known {
            let _ = missing.insert(uid.to_owned());
        }
    }
    missing.into_iter().collect()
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
            && !signers.iter().any(|s| {
                s.user_id == user_id && s.signing_key_fingerprint == device.signing_key_fingerprint
            })
        {
            signers.push(PrincipalPolicySignerKey {
                user_id: user_id.to_owned(),
                signing_key_fingerprint: device.signing_key_fingerprint.clone(),
                signing_public_key: public_key.clone(),
            });
        }
    }
}
