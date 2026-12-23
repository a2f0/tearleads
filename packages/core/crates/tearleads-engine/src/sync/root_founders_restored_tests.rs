//! A restore leaves no policy of an organization on the device. That must not read as
//! "nobody founded it" or as "whoever the server names".
#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_core::keying::KeyingVerificationCode;

use crate::backup::prepared_file::PreparedFile;

use super::{CLUB, Device, NOTES, ORG_ID, PLANS, Policies, WORK, assert_refused};

/// Alice's device, which knows that Carol founded the organization, after the restore
/// of its own backup.
fn restored(name: &str) -> Device {
    let mut device = Device::new(name);
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    device.read(&[&work], Policies::Served).unwrap();
    let club = device.root_by(&device.carol, ORG_ID, CLUB);
    device.read(&[&club], Policies::Offline).unwrap();
    let file = PreparedFile::of(&mut device.db);
    file.restore_onto(&mut device.db).unwrap();
    device.start_again();
    device.asked.clear();
    device
}

#[test]
fn a_restored_device_asks_again_who_founded_an_organization() {
    let mut device = restored("founder-restored");
    let plans = device.root_by(&device.carol, ORG_ID, PLANS);
    let waits = device.read(&[&plans], Policies::Offline).unwrap_err();
    assert!(waits.is_transient_failure(), "{waits:?}");
    assert!(!device.knows(ORG_ID, PLANS));
    assert_eq!(device.incidents(), 0);

    device.read(&[&plans], Policies::Served).unwrap();
    assert!(device.knows(ORG_ID, PLANS));
    let asked = device.asked.len();
    let notes = device.root_by(&device.carol, ORG_ID, NOTES);
    device.read(&[&notes], Policies::Offline).unwrap();
    assert_eq!(device.asked.len(), asked, "it is stored once more");

    let made_up = device.root_by(&device.eve, ORG_ID, "ctr-made-up");
    let read = device.read(&[&made_up], Policies::Served);
    assert_refused("made up", read, KeyingVerificationCode::SignerMismatch);
}

/// The checkpoint of the organization stays, so the first answer after a restore has to
/// lead to it.
#[test]
fn a_restored_device_takes_no_other_founder() {
    let mut device = restored("founder-restored-other");
    device.serve_founder(ORG_ID, 2);
    let made_up = device.root_by(&device.eve, ORG_ID, PLANS);
    let read = device.read(&[&made_up], Policies::Served);
    assert!(read.is_err(), "{:?}", device.asked);
    assert!(!device.knows(ORG_ID, PLANS));
    assert!(device.incidents() > 0);
}
