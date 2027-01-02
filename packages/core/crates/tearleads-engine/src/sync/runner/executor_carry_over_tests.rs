//! What an executor with new credentials takes over about other people's keys.

#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::sync::hex_lower;
use crate::sync::mutations::author::UserEncryptionTarget;
use crate::sync::runner::fixtures::note_executor;
use crate::test_support::read_from_the_start;

const PEER: &str = "u-peer";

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
    let mut prev = note_executor(1, 42);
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
    let devices = read_from_the_start(devices, &["1".repeat(64)]);
    prev.register_synced_user_chain(&root_key, &devices)
        .unwrap();
    prev.register_user_target(key_of_peer(2));

    for (own, expected) in [(None, 2), (Some(1), 2), (Some(3), 3)] {
        let mut next = note_executor(1, 42);
        if let Some(epoch) = own {
            next.register_user_target(key_of_peer(epoch));
        }
        next.carry_over_caches_from(&prev);
        assert!(next.trusted_user_chains.contains_key(PEER));
        let held = next.user_targets().get(PEER).unwrap();
        assert_eq!(held.user_key_epoch, expected, "{own:?}");
    }
}

/// The user switches organizations while the server answers a queued change, just after
/// a message made the device forget the folder that the change began with.
#[test]
fn a_change_in_flight_keeps_its_folder_when_the_credentials_are_replaced() {
    const FOLDER: &str = "folder-1";
    let mut prev = note_executor(1, 42);
    prev.prime_verified_container_projection(FOLDER.to_owned(), json!({ "path": [] }));
    let began_with = prev.pin_projections();
    prev.evict_container_projections(&StringSet::from_iter([FOLDER.to_owned()]));

    let mut next = note_executor(1, 42);
    next.carry_over_caches_from(&prev);
    assert!(next.cached_verified_container_projection(FOLDER).is_none());
    next.restore_pinned_projections(&began_with);
    assert!(next.cached_verified_container_projection(FOLDER).is_some());
    next.release_pinned_projections(&began_with);
    assert!(next.cached_verified_container_projection(FOLDER).is_none());
}
