#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Root-identity `PoP` and `/auth/user-identity/:userId` JSON test helpers.

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{
    AddedDevice, ChainAdvance, HeldSigningKey, UserDeviceChain,
};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{UnsignedRootIdentityPop, sign_root_identity_pop};
use zeroize::Zeroizing;

use crate::auth::device_enrollment::RootKeyMaterial;
use crate::auth::device_management::{DeviceListChange, DeviceMutationActor};
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::peer_claim::PeerClaimSigner;
use crate::sync::{decode_sha256_hex, hex_lower};

pub(crate) fn test_signed_root_identity_pop(
    api_origin: &str,
    user_id: &str,
    signing_pub: &[u8],
    signing_secret: &[u8],
    enc_pk: &[u8],
) -> Value {
    let unsigned = UnsignedRootIdentityPop::from_root_keys(
        user_id,
        api_origin,
        signing_pub,
        enc_pk,
        "2026-04-07T00:00:00.000Z",
    )
    .expect("valid test root_identity_pop inputs");
    let signed = sign_root_identity_pop(unsigned, signing_secret, &[], true)
        .expect("sign test root_identity_pop");
    serde_json::from_str(&signed.to_canonical_json().expect("canonical pop json"))
        .expect("parse test root_identity_pop json")
}

pub(crate) fn test_signed_user_identity_json(
    api_origin: &str,
    user_id: &str,
    signing_pub: &[u8],
    signing_secret: &[u8],
    enc_pk: &[u8],
) -> Value {
    let pop =
        test_signed_root_identity_pop(api_origin, user_id, signing_pub, signing_secret, enc_pk);
    json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(signing_pub),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(signing_pub)),
        "encapsulationPublicKey": encode_canonical_base64(enc_pk),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(enc_pk)),
        "rootIdentityPop": pop,
    })
}

pub(crate) fn test_signed_root_identity_json(
    api_origin: &str,
    user_id: &str,
    root: &RootKeyMaterial,
) -> Value {
    test_signed_user_identity_json(
        api_origin,
        user_id,
        &root.signing_public_key,
        &root.signing_secret_key,
        &root.recovery_public_key,
    )
}

/// `chain` as it stands after a sync that read it from its first link. Its devices came with
/// that link, and those that are not active left with the last one. `earlier` has the hashes
/// of the states before the head.
pub(crate) fn read_from_the_start(
    chain: UserDeviceChain,
    earlier: &[String],
) -> SyncedUserDeviceChain {
    let head_hash = chain.head_state_hash.clone().unwrap();
    let added_devices = chain
        .devices
        .iter()
        .map(|device| {
            let HeldSigningKey::Bytes(key) = &device.signing_public_key else {
                panic!("the key of {} is not held", device.device_id);
            };
            AddedDevice {
                device_id: device.device_id.clone(),
                signing_public_key: encode_canonical_base64(key),
                signing_key_fingerprint: device.signing_key_fingerprint.clone(),
                encapsulation_public_key: String::new(),
                encapsulation_key_fingerprint: device.encapsulation_key_fingerprint.clone(),
                added_at: device.added_at.clone(),
                added_version: 1.0,
                removed_version: (!device.active).then_some(chain.head_version),
            }
        })
        .collect();
    SyncedUserDeviceChain {
        advance: ChainAdvance {
            state_hashes: earlier
                .iter()
                .chain([&head_hash])
                .map(|hash| decode_sha256_hex(hash).unwrap())
                .collect(),
            added_devices,
            ..ChainAdvance::default()
        },
        checkpoint: UserDeviceChainCheckpoint {
            identity_trust_domain: "http://127.0.0.1".to_owned(),
            user_id: chain.user_id.clone(),
            root_signing_key_fingerprint: chain.root_signing_key_fingerprint.clone(),
            root_recovery_key_fingerprint: chain.root_recovery_key_fingerprint.clone(),
            version: i64::try_from(earlier.len()).unwrap() + 1,
            state_hash: head_hash,
            updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        },
        chain,
    }
}

/// The keys of `user_id`'s device, for the claims that its changes carry.
pub(crate) fn peer_claim_signer(
    seed: u8,
    user_id: &str,
    device_uuid: &str,
    state_hash: &str,
) -> PeerClaimSigner {
    let mut seed_bytes = [seed; 32];
    seed_bytes[31] = seed.wrapping_add(1);
    let (public_key, secret_key) = ml_dsa87_keygen(&seed_bytes).unwrap();
    PeerClaimSigner {
        user_id: user_id.to_owned(),
        device_id: device_signer_name(device_uuid, state_hash).unwrap(),
        key_fingerprint: hex_lower(&sha256_bytes(&public_key)),
        public_key,
        secret_key: Zeroizing::new(secret_key),
    }
}

/// A change that `actor` makes to the devices of the user with `root`.
pub(crate) fn device_list_change<'a>(
    user_id: &'a str,
    root: &'a RootKeyMaterial,
    actor: DeviceMutationActor<'a>,
    now_iso: &'a str,
) -> DeviceListChange<'a> {
    DeviceListChange {
        user_id,
        root_signing_public_key: &root.signing_public_key,
        root_recovery_public_key: &root.recovery_public_key,
        actor,
        now_iso,
    }
}

/// Who edits in `organization_id`: `user_id` at `device_id`, which signs with these keys.
pub(crate) fn author_with_keys(
    organization_id: &str,
    user_id: &str,
    device_id: &str,
    (public_key, secret_key): (Vec<u8>, Vec<u8>),
) -> ContainerMutationAuthor {
    ContainerMutationAuthor {
        organization_id: organization_id.to_owned(),
        signer_user_id: user_id.to_owned(),
        signer_device_id: device_id.to_owned(),
        signer_public_key: public_key,
        signer_secret_key: Zeroizing::new(secret_key),
    }
}
