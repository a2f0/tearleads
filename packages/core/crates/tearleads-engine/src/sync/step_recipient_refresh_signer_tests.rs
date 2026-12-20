//! Whoever signed a folder has to be read before the folder can be verified. The server
//! says who that is, so it can name a person there whose identity it makes up.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::hash::sha256_bytes;

use crate::admin_group_commit_fixtures::ORG;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};

use super::SyncError;
use super::hex_lower;
use super::mutations::{ContainerShareRecipient, UserEncryptionTarget};
use super::step_recipient_refresh_fixtures::{Folder, Repaired, stop};
use super::step_recipient_refresh_identity_tests::{Here, above_and_below, introduce, root_key_of};
use super::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use super::step_recipient_refresh_user_tests::{answer, opened, shared_with, target_of};

/// The last change of `folder`, as if `person` had signed it.
fn signed_by(folder: &Value, person: &DeviceChainFixture) -> Value {
    let mut change = folder["path"].as_array().unwrap().last().unwrap().clone();
    let event = &mut change["event"]["event"];
    event["signerUserId"] = json!(person.user_id);
    event["signerDeviceId"] = json!("root");
    event["signerKeyFingerprint"] = json!(hex_lower(&sha256_bytes(&person.root_sign_pk)));
    change
}

/// `folder` with one more change in its history, which nothing in it refers to.
fn with_a_stray_change(folder: &Value, person: &DeviceChainFixture) -> Value {
    let mut stray = signed_by(folder, person);
    stray["manifestHash"] = json!("e".repeat(64));
    let mut folder = folder.clone();
    let levels = folder["containerKeks"].as_array_mut().unwrap();
    let history = &mut levels.last_mut().unwrap()["containerManifestHistory"];
    history.as_array_mut().unwrap().push(stray);
    folder
}

/// Asks for a new key of `folder`, and of `below` if there is one. The server
/// introduces `person` as Dana.
fn repair_of(
    here: &mut Here,
    folder: &Value,
    below: Option<&Value>,
    person: &DeviceChainFixture,
) -> Repaired {
    let reads = |request: &HttpRequest| match below {
        Some(below) if asks_below(request) => Some(encode_container_query_response(&[below])),
        _ => introduce(person, request),
    };
    match below {
        Some(_) => here.repair(folder, reads, needs_a_key_below),
        None => here.repair(folder, reads, stop),
    }
}

#[test]
fn a_person_whom_the_server_names_as_a_signer_is_compared_as_well() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let shared = shared_with(&dana, &here.alice);
    let (above, below) = above_and_below(&dana, &here.alice);
    for (folder, below) in [(shared, None), (above, Some(below))] {
        let mut here = Here::new();
        let case = if below.is_some() { "below" } else { "itself" };
        // The first request for a key is sent before the server asks for the one below.
        let before = usize::from(below.is_some());
        let served = below
            .as_ref()
            .map(|below| with_a_stray_change(below, &dana));
        let stray = served
            .is_none()
            .then(|| with_a_stray_change(&folder, &dana));
        let first = stray.as_ref().unwrap_or(&folder);
        let refused = repair_of(&mut here, first, served.as_ref(), &invented);
        assert_eq!(refused.writes.len(), before, "{case}: {:?}", refused.result);
        assert!(
            matches!(refused.result, Err(SyncError::Keying(_))),
            "{case}"
        );
        here.assert_knows_nothing_of(dana.user_id, case);

        let honest = repair_of(&mut here, &folder, below.as_ref(), &dana);
        assert_eq!(
            honest.writes.len(),
            before + 1,
            "{case}: {:?}",
            honest.result
        );
        assert_eq!(
            opened(&honest.writes[before..], &dana.ep1_secret),
            1,
            "{case}"
        );
        assert_eq!(here.stored_key(dana.user_id), root_key_of(&dana), "{case}");
    }
    here.assert_knows_nothing_of(dana.user_id, "unused");
}

#[test]
fn a_folder_that_is_not_valid_leaves_nobody_behind() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let folder = shared_with(&dana, &here.alice);
    let mut forged = folder.clone();
    *forged["path"].as_array_mut().unwrap().last_mut().unwrap() = signed_by(&folder, &dana);

    let refused = repair_of(&mut here, &forged, None, &invented);
    assert_eq!(refused.writes.len(), 0);
    assert!(refused.result.is_err());
    here.assert_knows_nothing_of(dana.user_id, "forged");

    let honest = repair_of(&mut here, &folder, None, &dana);
    assert_eq!(honest.writes.len(), 1, "{:?}", honest.result);
    assert_eq!(here.stored_key(dana.user_id), root_key_of(&dana));
}

/// Dana with the key and the devices from after she removed one.
fn target_after_removal(dana: &DeviceChainFixture) -> UserEncryptionTarget {
    let key = derive_user_encryption_key_pair(&dana.ep2_secret).unwrap();
    UserEncryptionTarget {
        user_device_state_hash: dana.hash2.clone(),
        user_key_epoch: 2,
        key_fingerprint: hex_lower(&sha256_bytes(&key.public_key)),
        public_key: key.public_key,
        ..target_of(dana)
    }
}

/// This device has Dana's identity, but has never read her devices.
#[test]
fn devices_from_before_the_ones_that_the_folder_names_get_no_key() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    pin_fixture_root_identity(&mut here.org.storage, &dana);
    let target = target_after_removal(&dana);
    let recipient = ContainerShareRecipient::User {
        target: &target,
        access_level: "write",
    };
    let folder = Folder::new(&here.alice, &recipient, "ctr-dana").needs_key;

    let withheld = here.repair(&folder, |request| answer(&dana, false, request), stop);
    assert_eq!(withheld.writes.len(), 0, "{:?}", withheld.result);
    assert!(matches!(withheld.result, Err(SyncError::Keying(_))));

    let honest = here.repair(&folder, |request| answer(&dana, true, request), stop);
    assert_eq!(honest.writes.len(), 1, "{:?}", honest.result);
    assert_eq!(opened(&honest.writes, &dana.ep2_secret), 1);
    assert_eq!(opened(&honest.writes, &dana.ep1_secret), 0);
}

/// An identity that was stored earlier is not the one the folder is shared with.
#[test]
fn an_identity_stored_earlier_is_compared_with_the_folder() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    pin_fixture_root_identity(&mut here.org.storage, &invented);
    let folder = shared_with(&dana, &here.alice);
    assert_eq!(folder["organizationId"], json!(ORG));

    let refused = here.repair(&folder, |request| introduce(&invented, request), stop);
    assert_eq!(refused.writes.len(), 0, "{:?}", refused.result);
    assert!(matches!(refused.result, Err(SyncError::Keying(_))));
}
