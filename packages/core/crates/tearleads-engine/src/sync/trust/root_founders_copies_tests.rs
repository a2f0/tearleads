//! Copies of a folder's state, or policies, that nothing verified.
//!
//! The decoders keep the fields of an answer that they do not know, so the server
//! can put anything into a projection.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::SyncError;
use crate::sync::mutations::projection_verify::verify_container_writer_projection;
use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::sync::tests::sync_container_test_helpers::signer_keys_for;

use super::{
    CAROL, CLUB, Device, EVE, ORG_ID, OTHER_ORG, PLANS, Policies, WORK, document_linked_to,
};

const CODE: KeyingVerificationCode = KeyingVerificationCode::SignerMismatch;

/// Eve's root folder, its first state, and a copy of that state which says that
/// Carol signed it. She founded the organization.
fn made_up_root(device: &Device) -> (Value, Value, Value) {
    let folder = device.root_by(&device.eve, ORG_ID, PLANS);
    let history = folder["containerKeks"][0]["containerManifestHistory"]
        .as_array()
        .unwrap();
    let first = history.iter().find(|it| it["state"]["epoch"] == 1).unwrap();
    let mut copy = first.clone();
    let signer = std::mem::replace(&mut copy["event"]["event"]["signerUserId"], json!(CAROL));
    assert_eq!(signer, EVE);
    let first = first.clone();
    (folder, first, copy)
}

#[test]
fn a_first_state_that_nothing_verified_names_no_founder() {
    let mut device = Device::new("founder-copy");
    let (mut folder, _, copy) = made_up_root(&device);
    folder["documentContainerManifestHistory"] = json!([copy]);
    let read = device.read(&[&folder], Policies::Served);
    assert_refused("copy", read, CODE);
    assert!(!device.knows(ORG_ID, PLANS));
    assert!(device.incidents() > 0);
}

/// Nobody verifies keys of a folder that this user cannot open.
#[test]
fn the_keys_of_a_folder_that_cannot_be_opened_name_no_founder() {
    let mut device = Device::new("founder-copy-closed");
    let (folder, first, copy) = made_up_root(&device);
    let mut document = document_linked_to(&mut device, &folder);
    document["authorizingContainerPaths"][0]["containerKeks"][0]["containerManifestHistory"]
        .as_array_mut()
        .unwrap()
        .push(first);
    document["linkedContainerPublicPaths"][0]["containerKeks"] =
        json!([{ "containerManifestHistory": [copy] }]);
    assert_refused("copy", device.judge(&document), CODE);
}

/// Only one of them can be the verified one.
#[test]
fn a_state_with_two_different_copies_is_refused() {
    let mut device = Device::new("founder-copies");
    let (folder, first, copy) = made_up_root(&device);
    let mut document = document_linked_to(&mut device, &folder);
    document["documentContainerManifestHistory"] = json!([first, first]);
    assert_refused("same", device.judge(&document), CODE);
    document["documentContainerManifestHistory"] = json!([first, copy]);
    let judged = device.judge(&document);
    assert!(
        matches!(&judged, Err(SyncError::Crypto(why)) if why.starts_with("conflicting")),
        "{judged:?}"
    );
}

/// The engine takes the folder's key from the path, so it must be the verified one.
#[test]
fn a_path_with_another_copy_than_the_verified_one_is_refused() {
    let device = Device::new("founder-copy-path");
    let mut folder = device.root_by(&device.carol, ORG_ID, WORK);
    let signers = signer_keys_for(&[&device.alice, &device.carol]);
    let verify = |folder: &Value| {
        verify_container_writer_projection(
            crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire(folder),
            crate::sync::mutations::projection_verify::parse::ManifestBundleSliceWire::empty(),
            &signers,
            &StringMap::new(),
        )
    };
    let current = folder["path"][0].clone();
    folder["containerKeks"][0]["containerManifestHistory"]
        .as_array_mut()
        .unwrap()
        .push(current);
    verify(&folder).unwrap();
    folder["path"][0]["state"]["containerKeyPublicKey"] = json!("a key of the server");
    let verified = verify(&folder);
    assert!(
        matches!(&verified, Err(SyncError::Crypto(why)) if why.starts_with("conflicting")),
        "{verified:?}"
    );
}

/// The server answers with the policy of another organization. Only the folder that
/// needs it is refused.
#[test]
fn a_policy_that_does_not_verify_refuses_its_folder_alone() {
    let mut device = Device::new("founder-false-policy");
    let theirs = format!("/principals/organization/{OTHER_ORG}/policy");
    let ours = format!("/principals/organization/{ORG_ID}/policy");
    let policy = device.server.policies[&theirs].clone();
    let _ = device.server.policies.insert(ours, policy).unwrap();
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let club = device.root_by(&device.carol, OTHER_ORG, CLUB);
    device.read(&[&club, &work], Policies::Served).unwrap();
    assert!(device.knows(OTHER_ORG, CLUB) && !device.knows(ORG_ID, WORK));

    let read = device.read(&[&work, &club], Policies::Served);
    assert!(matches!(read, Err(SyncError::Keying(_))), "{read:?}");
    assert!(!device.knows(ORG_ID, WORK));
    assert!(device.incidents() > 0);
}
