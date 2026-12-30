//! Whose signature makes a document key one that this device writes with.
//!
//! Wrapping a key to a folder needs only the folder's public key, so the
//! signature on the content-key bundle is all that says where a key came from.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;

use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor};
use crate::test_support::TestRng;

use crate::sync::keys::content_key_signer_device::{Device, Pass, opens};
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, ORG, SIGNED_AT, content_key_bundle_citing, document_projection, link_document,
};
use crate::sync::keys::content_key_signer_folder::{FIRST_KEY, Folder, twin};
use crate::sync::mutations::rebase_container_writer_projection;

/// The key that the server chose and keeps.
const PLANTED_KEY: [u8; 32] = [0x66; 32];
const LOST_KEY: [u8; 32] = [0x33; 32];

/// An account that the server made, with a key that only its identity vouches for.
fn made_up_account() -> UserActor {
    let mut account = UserActor::new(&mut TestRng(99), ORG, "mallory", "root");
    let fingerprint = account.author.signer_key_fingerprint();
    account.author.signer_device_id = format!("signing-key:{fingerprint}");
    account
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
    assert_eq!(device.incident_codes(), [code], "{:?}", pass.result);
    assert_eq!(device.queued(), 1, "the edit is no longer queued");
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
    assert_eq!(device.incident_codes(), [] as [String; 0]);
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

/// The document is in a folder that Bob could write to, and in one inside it.
/// He lost that access, but the inner folder still names the outer one as it was.
#[test]
fn a_key_signed_through_the_parent_folder_before_the_signer_lost_access_is_refused() {
    for removed in [false, true] {
        let mut folder = Folder::new();
        let (alice, bob) = (twin(&folder.alice), twin(&folder.bob));
        let parent = folder.shared_with_bob("write");
        let child = folder_in(&mut SplitMixRng(5), &parent, "ctr-child", &alice);
        let rng = &mut folder.rng;
        let inside = link_document(rng, &child, &alice, &FIRST_KEY, None);
        let document = link_document(rng, &parent, &alice, &FIRST_KEY, Some(&inside));
        let parent = if removed {
            folder.without_bob(&parent)
        } else {
            share_container_at(rng, &parent, &alice, &bob, "read", SIGNED_AT).0
        };
        let now = rebase_container_writer_projection(&child, &parent).unwrap();
        let spec = BundleSpec {
            signer: &bob,
            epoch: 2,
            key: &PLANTED_KEY,
            opening: &[&child, &parent],
            targets: &[&child, &parent],
        };
        let bundle = content_key_bundle_citing(&mut folder.rng, &document, &spec, &[&child]);
        let served = document_projection(&document, &[&now, &parent], &[&child], &bundle);
        let mut device = Device::new(&alice, &[&alice, &bob]);
        let pass = device.sync(&served, &[]);
        assert_refused(&mut device, &pass, "rollback");
    }
}

/// Bob may write only to the inner folder. It still names the outer one as it
/// was before the state that his key is made for, which is no fault of his.
#[test]
fn a_key_signed_through_an_inner_folder_is_good_while_that_names_an_earlier_parent() {
    let mut folder = Folder::new();
    let (alice, bob) = (twin(&folder.alice), twin(&folder.bob));
    let parent = folder.created.clone();
    let child = folder_in(&mut SplitMixRng(5), &parent, "ctr-child", &alice);
    let rng = &mut folder.rng;
    let child = share_container_at(rng, &child, &alice, &bob, "write", SIGNED_AT).0;
    let inside = link_document(rng, &child, &alice, &FIRST_KEY, None);
    let document = link_document(rng, &parent, &alice, &FIRST_KEY, Some(&inside));
    let parent = share_container_at(rng, &parent, &alice, &bob, "read", SIGNED_AT).0;
    let now = rebase_container_writer_projection(&child, &parent).unwrap();
    let outer = &now["path"][0]["manifestHash"];
    assert_eq!(outer, &parent["path"][0]["manifestHash"]);
    assert_ne!(outer, &now["path"][1]["state"]["parentManifestHash"]);

    let spec = BundleSpec {
        signer: &bob,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[&now, &parent],
        targets: &[&now, &parent],
    };
    let bundle = content_key_bundle_citing(rng, &document, &spec, &[&now]);
    let served = document_projection(&document, &[&now, &parent], &[], &bundle);
    let mut device = Device::new(&alice, &[&alice, &bob]);
    let pass = device.sync(&served, &[]);
    pass.result.as_ref().unwrap();
    assert!(opens(&pass, 1, &FIRST_KEY));
    assert_eq!(device.incident_codes(), [] as [String; 0]);
    assert_eq!(device.queued(), 0);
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
/// the one of epoch 1, signed by `signer`, beside it. It has `read` the document
/// with a key for epoch 1 before.
fn sync_with_older_key(signer: &UserActor, read: Option<&[u8; 32]>) -> (Device, Pass) {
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
    if let Some(key) = read {
        device.has_read(&folder.bundle(&BundleSpec { key, ..older }));
    }
    let pass = device.sync(&projection, &[signer]);
    (device, pass)
}

#[test]
fn an_older_key_beside_pulled_edits_needs_a_writers_signature_too() {
    let (mut device, pass) = sync_with_older_key(&Folder::new().alice, None);
    pass.result.unwrap();
    assert_eq!(device.incident_codes(), [] as [String; 0]);

    let (mut device, pass) = sync_with_older_key(&made_up_account(), None);
    assert!(pass.result.is_err());
    assert_eq!(device.incident_codes(), ["unauthorized"]);
}

/// After a restore of the server, a writer makes the key of a lost epoch again.
/// A device that had read the document with the lost one goes on, and nothing
/// about it is a security incident.
#[test]
fn a_key_that_was_made_again_after_a_restore_is_no_incident() {
    let alice = Folder::new().alice;
    let (mut device, pass) = sync_with_older_key(&alice, Some(&LOST_KEY));
    pass.result.unwrap();
    assert_eq!(device.incident_codes(), [] as [String; 0]);

    let mut folder = Folder::new();
    let created = folder.created.clone();
    let lost = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &LOST_KEY,
        opening: &[&created],
        targets: &[&created],
    };
    let mut device = Device::new(&alice, &[&alice]);
    device.has_read(&folder.bundle(&lost));
    let pass = device.sync(&folder.serve_first_key(), &[]);
    pass.result.as_ref().unwrap();
    assert!(opens(&pass, 1, &FIRST_KEY));
    assert_eq!(device.incident_codes(), [] as [String; 0]);
}

#[test]
fn a_write_header_names_the_folder_keys_that_this_device_verified() {
    let mut folder = Folder::new();
    let mut projection = folder.serve_first_key();
    projection["documentKekTargets"]["documentKeyTargetHash"] = "0".repeat(64).into();
    let pass = Device::new(&folder.alice, &[&folder.alice]).sync(&projection, &[]);
    pass.result.unwrap();
    let header = &pass.pushed[0]["outgoingUpdates"][0]["writeHeader"];
    assert_eq!(
        header["targetHash"],
        projection["contentKeyBundle"]["targetHash"]
    );
}
