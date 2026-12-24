//! What an executor with new credentials takes over about other people's keys.

#![allow(clippy::unwrap_used)]

use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use super::DefaultSyncLaneExecutor;
use crate::sync::hex_lower;
use crate::sync::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};
use crate::sync::mutations::wraps::CallerUnwrapKeys;

const PEER: &str = "u-peer";

fn executor() -> DefaultSyncLaneExecutor {
    let (signer_public_key, secret_key) = ml_dsa87_keygen(&[1; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key,
        signer_secret_key: Zeroizing::new(secret_key),
    };
    DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "note", 42)
}

fn key_of_peer(user_key_epoch: u32) -> UserEncryptionTarget {
    UserEncryptionTarget {
        user_id: PEER.to_owned(),
        user_device_state_hash: format!("{user_key_epoch}").repeat(64),
        user_key_epoch,
        public_key: vec![7],
        key_fingerprint: "f".repeat(64),
    }
}

/// Whoever reads on from known devices hears nothing about a key that is not new.
#[test]
fn the_key_of_known_devices_is_taken_over_unless_a_newer_one_is_there() {
    let (root_key, _) = ml_dsa87_keygen(&[2; 32]).unwrap();
    let mut prev = executor();
    let devices = UserDeviceChain {
        user_id: PEER.to_owned(),
        root_signing_key_fingerprint: hex_lower(&sha256_bytes(&root_key)),
        root_recovery_key_fingerprint: "a".repeat(64),
        head_version: 2.0,
        head_key_epoch: 2.0,
        head_user_encryption_key_fingerprint: "f".repeat(64),
        head_state_hash: Some("2".repeat(64)),
        devices: Vec::new(),
        key_epoch_fingerprints: vec!["e".repeat(64), "f".repeat(64)],
    };
    prev.register_trusted_user_chain(&root_key, devices)
        .unwrap();
    prev.register_user_target(key_of_peer(2));

    for (own, expected) in [(None, 2), (Some(1), 2), (Some(3), 3)] {
        let mut next = executor();
        if let Some(epoch) = own {
            next.register_user_target(key_of_peer(epoch));
        }
        next.carry_over_caches_from(&prev);
        assert!(next.trusted_user_chain(PEER).is_some());
        let held = next.user_targets().get(PEER).unwrap();
        assert_eq!(held.user_key_epoch, expected, "{own:?}");
    }
}
