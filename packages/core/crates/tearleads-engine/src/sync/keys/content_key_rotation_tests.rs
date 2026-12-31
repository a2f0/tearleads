//! When a document needs a new key: once one of its folders has one, whatever
//! the server says about the key that the document has.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::collect_document_container_keks;
use crate::sync::keys::content_key_signer_device::{Device, Pass, opens};
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, LinkedDocument, ORG, carried_key_bundle, content_key_bundle,
    document_projection, link_document, unlink_document,
};
use crate::sync::keys::content_key_signer_folder::{FIRST_KEY, Folder, twin};
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::runner::executor_doc_purge::pull_frontier_expectations;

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

    /// The key that Bob unwraps from `bundle` while `document` is in his folder.
    fn key_given_to_bob(&self, document: &LinkedDocument, bundle: &Value) -> [u8; 32] {
        let projection = document_projection(document, &[&self.shared], &[], bundle);
        let folder_keys = collect_document_container_keks(
            &PureRustBulkCrypto,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&projection),
            &self.folder.bob.caller_keys(),
            &StringMap::new(),
        )
        .unwrap();
        let commitment = bundle["contentKeyCommitment"].as_str().unwrap();
        let targets = bundle["targets"].as_array();
        *unwrap_document_dek_from_targets(DOC, 1, commitment, targets, &folder_keys)
            .unwrap()
            .expect("the key is wrapped for Bob's folder")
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
    assert!(!opens(pass, 1, &FIRST_KEY), "Bob can read the edit");
    if let Some(body) = pass.pushed.first() {
        let header = &body["outgoingUpdates"][0]["writeHeader"];
        assert_eq!(header["contentKeyEpoch"], 2);
        assert_eq!(body["contentKeyBundle"]["contentKeyEpoch"], 2);
    } else {
        assert_eq!(device.queued(), 1, "the edit is no longer queued");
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

    for (projection, sent) in [(old_targets, 0), (new_hash, 1)] {
        let (mut device, pass) = rotated.sync(&projection);
        assert_hidden_from_bob(&mut device, &pass);
        assert_eq!(pass.pushed.len(), sent, "{:?}", pass.result);
    }
}

/// The server reads its target list before the folders. If a folder gets a new
/// key in between, its answer looks like the attack above. It costs one attempt.
#[test]
fn an_edit_waits_for_the_next_attempt_when_a_folder_changes_during_the_read() {
    let rotated = Rotated::new();
    let fresh = rotated.at(&rotated.current);
    let mut torn = fresh.clone();
    torn["documentKekTargets"] = rotated.at(&rotated.shared)["documentKekTargets"].clone();

    let (mut device, refused) = rotated.sync(&torn);
    let err = refused.result.unwrap_err();
    assert!(
        err.to_string()
            .contains("disagrees with verified container head"),
        "{err}"
    );
    assert!(!matches!(err, SyncError::Keying(_)), "{err}");
    assert_eq!(refused.pushed, [] as [Value; 0]);
    assert_eq!(device.queued(), 1);

    let sent = device.sync(&fresh, &[]);
    sent.result.as_ref().unwrap();
    assert_eq!(sent.pushed.len(), 1);
    assert_hidden_from_bob(&mut device, &sent);
    assert_eq!(device.queued(), 0);
    assert_eq!(device.incident_codes(), [] as [String; 0]);
    let row = get_document(&mut device.storage, device.app_kind, device.local_id);
    let failure = row.unwrap().unwrap().sync_failure;
    assert_eq!(failure, DocumentSyncFailure::None);
}

/// A key is wrapped for a folder state, so a share costs one new key although
/// the folder keeps its own, and the edits after it cost none.
#[test]
fn a_share_without_a_new_folder_key_costs_one_document_key() {
    let mut folder = Folder::new();
    let (alice, created) = (twin(&folder.alice), folder.created.clone());
    let shared = folder.shared_with_bob("write");
    for (wrapped_at, epoch) in [(&created, 2), (&shared, 1)] {
        let spec = BundleSpec {
            signer: &alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[wrapped_at],
            targets: &[wrapped_at],
        };
        let projection = folder.serve(&spec, &[&shared]);
        let pass = Device::new(&alice, &[&alice]).sync(&projection, &[]);
        pass.result.unwrap();
        let header = &pass.pushed[0]["outgoingUpdates"][0]["writeHeader"];
        assert_eq!(header["contentKeyEpoch"], epoch);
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
    let spec = BundleSpec {
        opening: &[&private],
        ..spec(&states)
    };
    let bundle = carried_key_bundle(rng, &first, &spec, &both);
    let projection = document_projection(&both, &states, &[], &bundle);
    let (mut device, pass) = rotated.sync(&projection);
    assert_hidden_from_bob(&mut device, &pass);
    assert_eq!(device.incident_codes(), ["object_mismatch"]);
}

/// The document was in Bob's folder for a while, with the key it already had.
/// Then Alice took it out. No folder that it is in now has changed.
#[test]
fn the_server_cannot_carry_a_key_over_an_unlink() {
    let mut rotated = Rotated::new();
    let (alice, private, first, both) = rotated.in_a_private_folder_first();
    let shared = rotated.shared.clone();
    let (one, two) = ([&private], [&private, &shared]);
    let mut served = |targets, at| {
        let spec = BundleSpec {
            signer: &alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[&private],
            targets,
        };
        carried_key_bundle(&mut rotated.folder.rng, &first, &spec, at)
    };
    let before = served(&two, &both);
    let alone = unlink_document(&mut SplitMixRng(0xA10), &shared, &alice, &both);
    let after = served(&one, &alone);
    assert_eq!(rotated.key_given_to_bob(&both, &before), FIRST_KEY);

    let projection = document_projection(&alone, &one, &[], &after);
    let (mut device, pass) = rotated.sync(&projection);
    assert_hidden_from_bob(&mut device, &pass);
    assert_eq!(device.incident_codes(), ["object_mismatch"]);
}

/// Every client gives a document a new key when it takes it out of a folder, and
/// the server asks for one. Such a document opens and takes edits, also once it
/// is linked to the same folder again, and its older key is still good.
#[test]
fn a_document_with_an_unlink_in_its_history_takes_edits() {
    const NEXT_KEY: [u8; 32] = [0x22; 32];
    let mut rotated = Rotated::new();
    let (alice, private, first, both) = rotated.in_a_private_folder_first();
    let shared = rotated.shared.clone();
    let rng = &mut rotated.folder.rng;
    let alone = unlink_document(rng, &shared, &alice, &both);
    let again = link_document(rng, &shared, &alice, &FIRST_KEY, Some(&alone));
    let (one, two) = ([&private], [&private, &shared]);
    let spec = |epoch, key, targets| BundleSpec {
        signer: &alice,
        epoch,
        key,
        opening: &one,
        targets,
    };
    let older = carried_key_bundle(rng, &first, &spec(1, &FIRST_KEY, &two), &both);
    for (document, folders) in [(&alone, &one[..]), (&again, &two[..])] {
        let bundle = carried_key_bundle(rng, &alone, &spec(2, &NEXT_KEY, folders), document);
        let projection = document_projection(document, folders, &[], &bundle);
        let mut device = Device::new(&alice, &[&alice]);
        device.older = vec![older.clone()];
        let pass = device.sync(&projection, &[]);
        pass.result.as_ref().unwrap();
        assert!(opens(&pass, 2, &NEXT_KEY), "the edit has another key");
        assert_eq!(device.queued(), 0);
        assert_eq!(device.incident_codes(), [] as [String; 0]);
    }
}

/// The server names a folder that a member cannot open only to those who write,
/// so a reader cannot tell whether the key is out of date, and need not.
#[test]
fn a_reader_pulls_without_the_folders_that_they_cannot_open() {
    let mut rotated = Rotated::new();
    let (alice, private, _, both) = rotated.in_a_private_folder_first();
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

    let (link_set, targets) = pull_frontier_expectations(
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&projection),
    )
    .unwrap();
    assert_eq!(both.manifest["manifestHash"], link_set);
    assert_eq!(bundle["targetHash"], targets);
}
