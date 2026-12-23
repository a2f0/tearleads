//! A backup says who a person is, and names a key that is not theirs.

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};

use super::*;
use crate::backup::prepared_file::PreparedFile;

/// A backup in which somebody has checked the key of `person` over a link.
fn file_that_vouches_for(person: &DeviceChainFixture) -> PreparedFile {
    let mut elsewhere = Here::new();
    let storage = &mut elsewhere.org.storage;
    pin_fixture_root_identity(storage, person);
    let pin = get_trusted_user_identity_pin(storage, ORIGIN, person.user_id).unwrap();
    let mut pin = pin.unwrap();
    pin.provenance = IdentityPinProvenance::Link;
    upsert_trusted_user_identity_pin(storage, &pin).unwrap();
    PreparedFile::of(storage)
}

/// Keys come from the devices that the server sends, and those have to fit the identity.
#[test]
fn a_false_identity_from_a_backup_gets_no_folder_key() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    for (vouched_for, writes) in [(&dana, 1), (&invented, 0)] {
        let mut here = Here::new();
        let folder = shared_with(&dana, &here.alice).needs_key;
        file_that_vouches_for(vouched_for)
            .restore_onto(&mut here.org.storage)
            .unwrap();
        let known = here.stored_key(dana.user_id);
        assert_eq!(known, Some(root_key_of(vouched_for)));

        let done = here.repair(&folder, |request| introduce(&dana, request), stop);
        assert_eq!(done.writes.len(), writes, "{:?}", done.result);
        assert_eq!(opened(&done.writes, &dana.ep1_secret), writes);
        if writes == 0 {
            assert!(matches!(done.result, Err(SyncError::Keying(_))));
        }
    }
}
