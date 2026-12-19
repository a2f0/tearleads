//! Whose signature makes a document key one that this device writes with.
//!
//! Wrapping a key to a folder needs only the folder's public key, so the
//! signature on the content-key bundle is all that says where a key came from.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::incidents::list_security_incidents;

use crate::sync_container_test_helpers::UserActor;
use crate::test_support::TestRng;

use super::content_key_signer_device::{Device, Pass, opens};
use super::content_key_signer_fixture::{BundleSpec, ORG};
use super::content_key_signer_folder::{FIRST_KEY, Folder, twin};

/// The key that the server chose and keeps.
const PLANTED_KEY: [u8; 32] = [0x66; 32];

/// An account that the server made, with a key that only its identity vouches for.
fn made_up_account() -> UserActor {
    let mut account = UserActor::new(&mut TestRng(99), ORG, "mallory", "root");
    let fingerprint = account.author.signer_key_fingerprint();
    account.author.signer_device_id = format!("signing-key:{fingerprint}");
    account
}

fn incident_codes(device: &mut Device) -> Vec<String> {
    let incidents = list_security_incidents(&mut device.storage, 8).unwrap();
    incidents.into_iter().map(|it| it.code).collect()
}

/// The device ended the pass with `code`: it told nobody the edit, kept it, and
/// recorded what it was served.
fn assert_refused(device: &mut Device, pass: &Pass, code: &str) {
    assert!(
        !opens(pass, 1, &PLANTED_KEY) && !opens(pass, 2, &PLANTED_KEY),
        "the server read the edit with its own key"
    );
    assert!(
        pass.pushed.is_empty(),
        "an edit was sent: {:?}",
        pass.result
    );
    assert!(pass.result.is_err(), "the pass was not refused");
    assert_eq!(incident_codes(device), [code], "{:?}", pass.result);
    let queued =
        list_queued_history_updates(&mut device.storage, device.app_kind, device.local_id).unwrap();
    assert_eq!(queued.len(), 1, "the edit is no longer queued");
}

/// Alice edits while the server serves a key of its own choice, signed by
/// `signer`, for the folder states that `states` gives: those the signer claims
/// to have signed at, and the current one that the key is wrapped to.
fn plant(
    signer: &UserActor,
    epoch: u32,
    states: impl FnOnce(&mut Folder) -> (Value, Value),
) -> (Device, Pass) {
    let mut folder = Folder::new();
    let (opening, current) = states(&mut folder);
    let spec = BundleSpec {
        signer,
        epoch,
        key: &PLANTED_KEY,
        opening: &[&opening],
        targets: &[&current],
    };
    let projection = folder.serve(&spec, &[&current]);
    let mut device = Device::new(&folder.alice, &[&folder.alice, &folder.bob]);
    let pass = device.sync(&projection, &[signer]);
    (device, pass)
}

#[test]
fn an_edit_is_sent_under_the_key_of_the_folders_owner() {
    let mut folder = Folder::new();
    let projection = folder.serve_first_key();
    let mut device = Device::new(&folder.alice, &[&folder.alice]);
    let pass = device.sync(&projection, &[]);
    pass.result.as_ref().unwrap();
    assert!(opens(&pass, 1, &FIRST_KEY));
    assert!(!opens(&pass, 1, &PLANTED_KEY));
    assert_eq!(incident_codes(&mut device), [] as [String; 0]);
}

#[test]
fn a_key_signed_by_an_account_the_server_made_is_refused() {
    for epoch in [1, 2] {
        let (mut device, pass) = plant(&made_up_account(), epoch, |folder| {
            (folder.created.clone(), folder.created.clone())
        });
        assert_refused(&mut device, &pass, "unauthorized");
    }
}

#[test]
fn a_key_signed_by_a_member_who_may_only_read_is_refused() {
    let (mut device, pass) = plant(&Folder::new().bob, 2, |folder| {
        let shared = folder.shared_with_bob("read");
        (shared.clone(), shared)
    });
    assert_refused(&mut device, &pass, "unauthorized");
}

#[test]
fn a_key_signed_by_a_removed_member_for_the_folder_after_the_removal_is_refused() {
    let (mut device, pass) = plant(&Folder::new().bob, 2, |folder| {
        let shared = folder.shared_with_bob("write");
        let current = folder.without_bob(&shared);
        (current.clone(), current)
    });
    assert_refused(&mut device, &pass, "unauthorized");
}

#[test]
fn a_key_signed_for_the_folder_before_a_removal_and_wrapped_to_the_one_after_is_refused() {
    let (mut device, pass) = plant(&Folder::new().bob, 2, |folder| {
        let shared = folder.shared_with_bob("write");
        let current = folder.without_bob(&shared);
        (shared, current)
    });
    assert_refused(&mut device, &pass, "object_mismatch");
}

#[test]
fn a_new_folder_name_is_not_sent_under_a_key_the_server_made() {
    let mallory = made_up_account();
    let mut folder = Folder::new();
    let created = folder.created.clone();
    let honest = folder.serve_first_key();
    let spec = BundleSpec {
        signer: &mallory,
        epoch: 2,
        key: &PLANTED_KEY,
        opening: &[&created],
        targets: &[&created],
    };
    let planted = folder.serve(&spec, &[&created]);

    let mut device = Device::renaming("ctr-root", &folder.alice, &[&folder.alice]);
    let pass = device.sync(&honest, &[]);
    pass.result.as_ref().unwrap();
    assert!(opens(&pass, 1, &FIRST_KEY));

    let mut device = Device::renaming("ctr-root", &folder.alice, &[&folder.alice]);
    let pass = device.sync(&planted, &[&mallory]);
    assert_refused(&mut device, &pass, "unauthorized");
}

/// Alice's device after a sync that served the key of epoch 2 as current and
/// the one of epoch 1, signed by `signer`, beside it.
fn sync_with_older_key(signer: &UserActor) -> (Device, Pass) {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let current = BundleSpec {
        signer: &alice,
        epoch: 2,
        key: &[0x22; 32],
        opening: &[&created],
        targets: &[&created],
    };
    let older = BundleSpec {
        signer,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[&created],
        targets: &[&created],
    };
    let projection = folder.serve(&current, &[&created]);
    let mut device = Device::new(&folder.alice, &[&folder.alice, &folder.bob]);
    device.older = vec![folder.bundle(&older)];
    let pass = device.sync(&projection, &[signer]);
    (device, pass)
}

#[test]
fn an_older_key_beside_pulled_edits_needs_a_writers_signature_too() {
    let (mut device, pass) = sync_with_older_key(&Folder::new().alice);
    pass.result.unwrap();
    assert_eq!(incident_codes(&mut device), [] as [String; 0]);

    let (mut device, pass) = sync_with_older_key(&made_up_account());
    assert!(pass.result.is_err());
    assert_eq!(incident_codes(&mut device), ["unauthorized"]);
}

#[test]
fn another_key_for_an_epoch_this_device_has_read_is_refused_whoever_signed_it() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let known = folder.serve_first_key();
    let spec = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &PLANTED_KEY,
        opening: &[&created],
        targets: &[&created],
    };
    let replaced = folder.serve(&spec, &[&created]);
    let device_that_read = |projection: &Value| {
        let mut device = Device::new(&alice, &[&alice]);
        let bundle = known["contentKeyBundle"].to_string();
        let _ = device
            .storage
            .exec(&SqlQuery {
                sql: r#"UPDATE "documents" SET content_key_bundle = ?1"#.to_owned(),
                bindings: vec![SqlValue::Text(bundle)],
            })
            .unwrap();
        let pass = device.sync(projection, &[]);
        (device, pass)
    };

    let (_, pass) = device_that_read(&known);
    pass.result.as_ref().unwrap();
    assert!(opens(&pass, 1, &FIRST_KEY));

    let (mut device, pass) = device_that_read(&replaced);
    assert_refused(&mut device, &pass, "equivocation");
}
