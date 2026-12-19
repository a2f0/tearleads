//! When a document needs a new key: once one of its folders has one, whatever
//! the server says about the key that the document has.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::history::list_queued_history_updates;

use crate::sync_container_test_helpers::{UserActor, make_root_plan};
use crate::test_support::TestRng;

use super::content_key_signer_device::{Device, Pass, opens};
use super::content_key_signer_fixture::{
    BundleSpec, LinkedDocument, ORG, content_key_bundle, document_projection, link_document,
};
use super::content_key_signer_folder::{FIRST_KEY, Folder, twin};
use super::executor_doc_purge::pull_frontier_expectations;

/// The document of a folder that Bob could write to, with the key he knows, and
/// the folder before and after Alice removed him.
struct Rotated {
    folder: Folder,
    bundle: Value,
    shared: Value,
    current: Value,
}

impl Rotated {
    fn new() -> Self {
        let mut folder = Folder::new();
        let alice = twin(&folder.alice);
        let shared = folder.shared_with_bob("write");
        let current = folder.without_bob(&shared);
        let spec = BundleSpec {
            signer: &alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[&shared],
            targets: &[&shared],
        };
        let bundle = folder.bundle(&spec);
        Self {
            folder,
            bundle,
            shared,
            current,
        }
    }

    /// Alice, her private folder, a document of hers in it, and the same document
    /// once she linked it to the folder that she shares with Bob as well.
    fn in_a_private_folder_first(&mut self) -> (UserActor, Value, LinkedDocument, LinkedDocument) {
        let alice = twin(&self.folder.alice);
        let private = make_root_plan(&mut TestRng(7), ORG, "ctr-private", &alice).writer_projection;
        let rng = &mut self.folder.rng;
        let first = link_document(rng, &private, &alice, &FIRST_KEY, None);
        let both = link_document(rng, &self.shared, &alice, &FIRST_KEY, Some(&first));
        (alice, private, first, both)
    }

    /// The document while its folder is at `folder`.
    fn at(&self, folder: &Value) -> Value {
        document_projection(
            &self.folder.document,
            &[folder],
            &[&self.shared],
            &self.bundle,
        )
    }

    fn sync(&self, projection: &Value) -> (Device, Pass) {
        let alice = &self.folder.alice;
        let mut device = Device::new(alice, &[alice]);
        let pass = device.sync(projection, &[]);
        (device, pass)
    }
}

/// The edit stayed on the device, or it went out under a key Bob cannot know.
fn assert_hidden_from_bob(device: &mut Device, pass: &Pass) {
    assert!(
        !opens(pass, 1, &FIRST_KEY),
        "the removed member can read the edit"
    );
    if let Some(body) = pass.pushed.first() {
        let header = &body["outgoingUpdates"][0]["writeHeader"];
        assert_eq!(header["contentKeyEpoch"], 2);
        assert_eq!(body["contentKeyBundle"]["contentKeyEpoch"], 2);
    } else {
        let kind = (device.app_kind, device.local_id);
        let queued = list_queued_history_updates(&mut device.storage, kind.0, kind.1).unwrap();
        assert_eq!(queued.len(), 1, "the edit is no longer queued");
    }
}

#[test]
fn an_edit_after_a_removal_gets_a_new_key() {
    let rotated = Rotated::new();
    let (mut device, pass) = rotated.sync(&rotated.at(&rotated.current));
    pass.result.as_ref().unwrap();
    assert_eq!(pass.pushed.len(), 1);
    assert_hidden_from_bob(&mut device, &pass);
}

#[test]
fn the_server_cannot_call_the_key_from_before_a_removal_current() {
    let rotated = Rotated::new();
    let truth = rotated.at(&rotated.current);

    let mut old_targets = truth.clone();
    old_targets["documentKekTargets"] = rotated.at(&rotated.shared)["documentKekTargets"].clone();

    let mut new_hash = truth.clone();
    new_hash["contentKeyBundle"]["targetHash"] =
        truth["documentKekTargets"]["documentKeyTargetHash"].clone();

    for projection in [old_targets, new_hash] {
        let (mut device, pass) = rotated.sync(&projection);
        assert_hidden_from_bob(&mut device, &pass);
    }
}

/// The document was linked to Bob's folder without a new key, so no signed
/// bundle names that folder. The server says that its wrap is for the new key.
#[test]
fn a_later_linked_folder_is_held_to_the_key_it_was_linked_with() {
    let mut rotated = Rotated::new();
    let (alice, private, first, both) = rotated.in_a_private_folder_first();
    let rng = &mut rotated.folder.rng;
    let spec = |targets| BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[],
        targets,
    };
    let states = [&private, &rotated.current];
    let mut bundle = content_key_bundle(
        rng,
        &first,
        &BundleSpec {
            opening: &[&private],
            ..spec(&states)
        },
    );
    bundle["linkSetManifestHash"] = both.manifest["manifestHash"].clone();
    let projection = document_projection(&both, &states, &[], &bundle);
    let (mut device, pass) = rotated.sync(&projection);
    assert_hidden_from_bob(&mut device, &pass);
}

/// The server names a folder that a member cannot open only to those who write,
/// so a reader cannot tell whether the key is out of date, and need not.
#[test]
fn a_reader_pulls_without_the_folders_that_they_cannot_open() {
    let mut rotated = Rotated::new();
    let (alice, private, first, both) = rotated.in_a_private_folder_first();
    let rng = &mut rotated.folder.rng;
    let states = [&private, &rotated.shared];
    let spec = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &states,
        targets: &states,
    };
    let bundle = content_key_bundle(rng, &both, &spec);
    let projection = document_projection(&both, &[&rotated.shared], &states, &bundle);

    let (link_set, targets) = pull_frontier_expectations(&projection).unwrap();
    assert_eq!(both.manifest["manifestHash"], link_set);
    assert_eq!(bundle["targetHash"], targets);
}
