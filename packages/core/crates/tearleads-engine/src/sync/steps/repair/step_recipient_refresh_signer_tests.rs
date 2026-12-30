//! Whoever signed a folder has to be read before the folder can be verified. The server
//! says who that is, so it can name a person there whose identity it makes up.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::hash::sha256_bytes;

use crate::admin::tests::admin_group_commit_fixtures::ORG;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;

use crate::sync::SyncError;
use crate::sync::hex_lower;
use crate::sync::mutations::{ContainerShareRecipient, UserEncryptionTarget};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{Folder, Repaired, stop};
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{
    Here, above_and_below, introduce, root_key_of,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    answer, opened, shared_with, target_of,
};
use crate::sync::trust::device_chain::USER_DEVICE_CHAIN_PAGE_LIMIT;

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

/// The server adds a change to a folder that Dana seems to have signed, and makes up who
/// Dana is. Without `below` that is `folder`, which gets a new key.
fn name_dana_as_a_signer(folder: &Value, below: Option<&Value>, dana: &DeviceChainFixture) {
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    // The first request for a key is sent before the server asks for the one below.
    let before = usize::from(below.is_some());
    let stray = with_a_stray_change(below.unwrap_or(folder), dana);
    let refused = match below {
        Some(_) => repair_of(&mut here, folder, Some(&stray), &invented),
        None => repair_of(&mut here, &stray, None, &invented),
    };
    assert_eq!(refused.writes.len(), before, "{:?}", refused.result);
    assert!(matches!(refused.result, Err(SyncError::Keying(_))));
    here.assert_knows_nothing_of(dana.user_id, "invented");

    let honest = repair_of(&mut here, folder, below, dana);
    assert_eq!(honest.writes.len(), before + 1, "{:?}", honest.result);
    assert_eq!(opened(&honest.writes[before..], &dana.ep1_secret), 1);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(dana)));
}

#[test]
fn a_person_whom_the_server_names_as_a_signer_is_compared_as_well() {
    let dana = build_device_chain_fixture();
    let folder = shared_with(&dana, &Here::new().alice).needs_key;
    name_dana_as_a_signer(&folder, None, &dana);
}

#[test]
fn a_signer_whom_the_server_names_in_a_folder_below_is_compared_as_well() {
    let dana = build_device_chain_fixture();
    let (above, below) = above_and_below(&dana, &Here::new().alice);
    name_dana_as_a_signer(&above, Some(&below), &dana);
}

#[test]
fn a_folder_that_is_not_valid_leaves_nobody_behind() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let folder = shared_with(&dana, &here.alice).needs_key;
    let mut forged = folder.clone();
    *forged["path"].as_array_mut().unwrap().last_mut().unwrap() = signed_by(&folder, &dana);

    let refused = repair_of(&mut here, &forged, None, &invented);
    assert_eq!(refused.writes.len(), 0);
    assert!(refused.result.is_err());
    here.assert_knows_nothing_of(dana.user_id, "forged");

    let honest = repair_of(&mut here, &folder, None, &dana);
    assert_eq!(honest.writes.len(), 1, "{:?}", honest.result);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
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

    // The first try reads the devices from the start, and the next one goes on from there.
    for start in ["", "?afterVersion=1"] {
        let withheld = here.repair(&folder, |request| answer(&dana, false, request), stop);
        assert_eq!(withheld.writes.len(), 0, "{start}: {:?}", withheld.result);
        assert!(matches!(withheld.result, Err(SyncError::Keying(_))));
        let path = format!("/auth/device-states/{}{start}", dana.user_id);
        assert_eq!(withheld.reads.len(), 1, "{:?}", withheld.reads);
        assert!(withheld.reads[0].ends_with(&path), "{:?}", withheld.reads);
    }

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
    let folder = shared_with(&dana, &here.alice).needs_key;
    assert_eq!(folder["organizationId"], json!(ORG));

    let refused = here.repair(&folder, |request| introduce(&invented, request), stop);
    assert_eq!(refused.writes.len(), 0, "{:?}", refused.result);
    assert!(matches!(refused.result, Err(SyncError::Keying(_))));
}

/// The server gives somebody whom this device knows devices that they have not signed.
#[test]
fn devices_of_somebody_else_are_refused_and_reported() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    pin_fixture_root_identity(&mut here.org.storage, &dana);
    let folder = shared_with(&dana, &here.alice).needs_key;

    // A list that cannot be read says nothing about anybody.
    for status in [403, 500] {
        let unread = |_: &HttpRequest| Some(json_resp(status, &json!({ "error": "no answer" })));
        let stopped = here.repair(&folder, unread, stop);
        assert_eq!(stopped.writes.len(), 0, "{status}: {:?}", stopped.result);
        assert!(stopped.result.is_err(), "{status}");
        assert_eq!(here.incidents(), [], "{status}");
    }
    // One incident for the person, however often the device tries.
    for tries in 1..=3 {
        let refused = here.repair(&folder, |request| answer(&invented, false, request), stop);
        assert_eq!(refused.writes.len(), 0, "{:?}", refused.result);
        assert!(matches!(refused.result, Err(SyncError::Keying(_))));
        let incidents = here.incidents();
        assert_eq!(incidents.len(), 1, "{incidents:?}");
        let (_, person, count) = &incidents[0];
        assert_eq!((person.as_deref(), *count), (Some(dana.user_id), tries));
    }
    let done = here.repair(&folder, |request| answer(&dana, false, request), stop);
    assert_eq!(done.writes.len(), 1, "{:?}", done.result);
}

/// The server has nothing only if it says so at once. Later on an answer is missing.
#[test]
fn a_list_of_devices_that_breaks_off_is_no_answer() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let folder = shared_with(&dana, &here.alice).needs_key;
    let links: Vec<Value> = (1..=USER_DEVICE_CHAIN_PAGE_LIMIT)
        .map(|version| json!({ "state": { "version": version } }))
        .collect();
    let breaks_off = |request: &HttpRequest| {
        let (_, after) = request.url.split_once("/auth/device-states/")?;
        Some(if after.contains("afterVersion=") {
            json_resp(404, &json!({ "error": "User not found" }))
        } else {
            json_resp(200, &json!({ "head": null, "links": links }))
        })
    };
    let reads = |request: &HttpRequest| breaks_off(request).or_else(|| introduce(&dana, request));
    let stopped = here.repair(&folder, reads, stop);
    assert_eq!((stopped.reads.len(), stopped.writes.len()), (3, 0));
    let error = stopped.result.unwrap_err();
    assert!(
        matches!(error, SyncError::HttpStatus(ref http) if http.status == 404),
        "{error:?}"
    );
    here.assert_knows_nothing_of(dana.user_id, "breaks off");
}
