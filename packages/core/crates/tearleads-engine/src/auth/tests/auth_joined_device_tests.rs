//! How an install stores a device that has just joined an account.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, get_trusted_user_identity_pin, get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;

use super::auth_device_enrollment_tests::gen_root_keys;
use crate::auth::device_enrollment::RootKeyMaterial;
use crate::auth::device_pairing_types::JoinedDevice;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/// A device at `version` of the device chain, which `root` signed.
struct Joining<'a> {
    root: &'a RootKeyMaterial,
    row: UserDeviceEnrollment,
    checkpoint: UserDeviceChainCheckpoint,
}

impl<'a> Joining<'a> {
    fn new(root: &'a RootKeyMaterial, device_id: &str, version: i64) -> Self {
        let updated_at = format!("2026-04-0{version}T12:00:00.000Z");
        let state_hash = hex_lower(&sha256_bytes(&version.to_be_bytes()));
        Self {
            root,
            row: UserDeviceEnrollment {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: ALICE.to_owned(),
                status: DeviceEnrollmentStatus::Enrolled,
                device_id: device_id.to_owned(),
                signing_public_key: "c2lnbg==".to_owned(),
                signing_private_key: "c2VjcmV0".to_owned(),
                encapsulation_public_key: "a2Vt".to_owned(),
                encapsulation_secret_key: "c2VjcmV0".to_owned(),
                key_epoch_secrets: r#"["c2VjcmV0"]"#.to_owned(),
                chain_version: version,
                chain_state_hash: state_hash.clone(),
                updated_at: updated_at.clone(),
            },
            checkpoint: UserDeviceChainCheckpoint {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: ALICE.to_owned(),
                root_signing_key_fingerprint: hex_lower(&sha256_bytes(&root.signing_public_key)),
                root_recovery_key_fingerprint: hex_lower(&sha256_bytes(&root.recovery_public_key)),
                version,
                state_hash,
                updated_at,
            },
        }
    }

    fn joined(&self) -> JoinedDevice<'_> {
        JoinedDevice {
            root_signing_public_key: &self.root.signing_public_key,
            root_recovery_public_key: &self.root.recovery_public_key,
            checkpoint: &self.checkpoint,
            row: &self.row,
        }
    }

    fn replace_stored(&self, db: &mut impl StoragePort) -> Result<UserDeviceEnrollment, SyncError> {
        let joined = self.joined();
        joined.persist(db, "join_device", |tx| joined.retire_previous(tx))
    }

    fn stored_checkpoint(&self, db: &mut impl StoragePort) -> Option<UserDeviceChainCheckpoint> {
        let (signing, recovery) = (
            &self.checkpoint.root_signing_key_fingerprint,
            &self.checkpoint.root_recovery_key_fingerprint,
        );
        get_user_device_chain_checkpoint(db, ORIGIN, ALICE, signing, recovery).unwrap()
    }
}

/// An install that holds `device-1`, at version 2 of a chain signed by the root key.
fn install_with_a_device(name: &str) -> (TempTestDir, NativeSqliteConnection, RootKeyMaterial) {
    let dir = TempTestDir::new(name);
    let mut db = open_chacha_db(&dir, "db.sqlite", 0x13);
    let root = gen_root_keys(&mut TestRng(5));
    let first = Joining::new(&root, "device-1", 2);
    first.replace_stored(&mut db).unwrap();
    (dir, db, root)
}

fn stored_row(db: &mut impl StoragePort) -> Option<UserDeviceEnrollment> {
    get_user_device_enrollment(db, ORIGIN, ALICE).unwrap()
}

#[test]
fn a_joined_device_is_stored_with_its_pin_and_checkpoint() {
    let dir = TempTestDir::new("joined-device");
    let mut db = open_chacha_db(&dir, "db.sqlite", 0x11);
    let root = gen_root_keys(&mut TestRng(3));
    let first = Joining::new(&root, "device-1", 2);

    let saved = first
        .joined()
        .persist(&mut db, "join_device", |tx| {
            assert!(get_user_device_enrollment(tx, ORIGIN, ALICE)?.is_none());
            Ok(())
        })
        .unwrap();

    assert_eq!(saved, first.row);
    assert_eq!(stored_row(&mut db), Some(saved));
    assert_eq!(
        first.stored_checkpoint(&mut db),
        Some(first.checkpoint.clone())
    );
    let pin = get_trusted_user_identity_pin(&mut db, ORIGIN, ALICE).unwrap();
    assert_eq!(pin.unwrap().first_seen_at, first.row.updated_at);
}

#[test]
fn a_device_under_other_root_keys_is_refused_and_changes_nothing() {
    let (_dir, mut db, root) = install_with_a_device("joined-device-pin");
    let first = Joining::new(&root, "device-1", 2);
    let other_root = gen_root_keys(&mut TestRng(4));
    let pin = get_trusted_user_identity_pin(&mut db, ORIGIN, ALICE).unwrap();

    let stranger = Joining::new(&other_root, "device-2", 3);
    let refusal = stranger.replace_stored(&mut db).unwrap_err();

    // The reason is the pin's own, not the placeholder that ends the savepoint.
    assert!(
        !refusal.to_string().contains("join_device pin failed"),
        "{refusal}"
    );
    assert_eq!(stored_row(&mut db), Some(first.row.clone()));
    assert_eq!(stranger.stored_checkpoint(&mut db), None);
    assert_eq!(
        get_trusted_user_identity_pin(&mut db, ORIGIN, ALICE).unwrap(),
        pin
    );
}

#[test]
fn only_a_retired_device_makes_room_for_the_next_one() {
    let (_dir, mut db, root) = install_with_a_device("joined-device-next");
    let first = Joining::new(&root, "device-1", 2);

    let next = Joining::new(&root, "device-2", 3);
    let refusal = next.joined().persist(&mut db, "join_device", |_| Ok(()));
    assert!(
        matches!(refusal, Err(SyncError::Repo(RepoError::Conflict(_)))),
        "{refusal:?}"
    );
    assert_eq!(stored_row(&mut db), Some(first.row.clone()));
    assert_eq!(
        first.stored_checkpoint(&mut db),
        Some(first.checkpoint.clone())
    );

    assert_eq!(next.replace_stored(&mut db).unwrap(), next.row);
    assert_eq!(stored_row(&mut db), Some(next.row.clone()));
    assert_eq!(
        next.stored_checkpoint(&mut db),
        Some(next.checkpoint.clone())
    );
}

#[test]
fn retiring_scrubs_another_device_and_spares_the_same_one() {
    let (_dir, mut db, root) = install_with_a_device("joined-device-retire");
    let first = Joining::new(&root, "device-1", 2);

    let same = Joining::new(&root, "device-1", 3);
    same.joined().retire_previous(&mut db).unwrap();
    assert_eq!(stored_row(&mut db), Some(first.row.clone()));

    let next = Joining::new(&root, "device-2", 3);
    next.joined().retire_previous(&mut db).unwrap();
    let retired = stored_row(&mut db).unwrap();
    assert_eq!(retired.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(retired.device_id, "device-1");
    assert_eq!(retired.signing_private_key, "");
    assert_eq!(retired.updated_at, next.row.updated_at);
}
