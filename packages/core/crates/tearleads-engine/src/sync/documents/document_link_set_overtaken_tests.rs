//! A note is in a folder and is taken out of one below it, or put there. The folder
//! below names the one above in its present state. If Bob was removed there after the
//! note was read, the note's new key must not be made for the key that he has.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::{folder_in, rekeyed};
use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::test_support::{TestRng, seed_founder};

use super::DocumentLinkSetOp;
use crate::sync::SyncError;
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::content_key_signer_device::Device;
use crate::sync::keys::content_key_signer_fixture::{DOC, ORG, SIGNED_AT, document_made_in};
use crate::sync::keys::content_key_signer_folder::{Folder, twin};
use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync::mutations::wraps::unwrap_container_kek_path_for_mutation;
use crate::sync::recipient_checkpoints::Recipient;
use crate::sync::verified_read::is_rollback_refusal;

/// The folder that Bob was removed from, and the one below it, each in all its states:
/// before that, after it, and with two more keys since.
struct Nested {
    alice: UserActor,
    above: Vec<Value>,
    below: Vec<Value>,
    bobs_keys: StringMap<Zeroizing<[u8; 32]>>,
}

const BEFORE: usize = 0;
const NOW: usize = 1;

impl Nested {
    fn new() -> Self {
        let mut folder = Folder::new();
        let alice = twin(&folder.alice);
        let shared = folder.shared_with_bob("write");
        let mut above = vec![shared.clone(), folder.without_bob(&shared)];
        above.push(rekeyed(&above[NOW], &alice));
        above.push(rekeyed(&above[NOW + 1], &alice));
        let mut below = vec![folder_in(&mut TestRng(41), &shared, "ctr-below", &alice)];
        for state in &above[NOW..] {
            let behind = rebase_container_writer_projection(below.last().unwrap(), state);
            below.push(rekeyed(&behind.unwrap(), &alice));
        }
        let bobs_keys = unwrap_container_kek_path_for_mutation(
            &PureRustBulkCrypto,
            crate::sync::mutations::ContainerProjectionWire::from_wire(&below[BEFORE]),
            &folder.bob.caller_keys(),
            &StringMap::new(),
        )
        .unwrap();
        Self {
            alice,
            above,
            below,
            bobs_keys,
        }
    }

    /// The note as it was made before Bob was removed, with its folders as they are
    /// `at` that time. It is in the one below only for an unlink.
    fn served(&self, op: DocumentLinkSetOp, at: usize) -> Value {
        let (above, below) = (&self.above, &self.below);
        let mut made_in = vec![&above[BEFORE]];
        let mut current = vec![&above[at]];
        if op == DocumentLinkSetOp::Unlink {
            made_in.push(&below[BEFORE]);
            current.push(&below[at]);
        }
        document_made_in(&self.alice, &made_in, &current)
    }

    /// Whether Bob opens the key of the note that a change was sent with.
    fn bob_opens(&self, change: &Value) -> bool {
        let bundle = &change["contentKeyBundle"];
        let epoch = u32::try_from(bundle["contentKeyEpoch"].as_u64().unwrap()).unwrap();
        unwrap_document_dek_from_targets(
            DOC,
            epoch,
            bundle["contentKeyCommitment"].as_str().unwrap(),
            bundle["targets"].as_array(),
            &self.bobs_keys,
        )
        .unwrap()
        .is_some()
    }
}

/// Reads the note before the removal and then its other folder after it. From the
/// second time on, an honest server has the note after the removal too.
fn relink_past_the_removal(op: DocumentLinkSetOp, is_honest: bool) {
    let nested = Nested::new();
    let mut device = Device::new(&nested.alice, &[&nested.alice]);
    let reads = Cell::new(0);
    let folder = || nested.below[NOW].clone();
    let pass = device.relink_with(op, folder, || {
        let is_first = reads.replace(reads.get() + 1) == 0;
        nested.served(op, if is_honest && !is_first { NOW } else { BEFORE })
    });

    for change in &pass.pushed {
        assert!(!nested.bob_opens(change), "Bob opens the key of the note");
    }
    assert_eq!(reads.get(), 2);
    if is_honest {
        assert!(pass.result.is_ok(), "{:?}", pass.result);
        assert_eq!(pass.pushed.len(), 1);
        assert_eq!(device.incident_codes(), Vec::<String>::new());
    } else {
        assert!(is_rollback_refusal(&pass.result.unwrap_err()));
        assert_eq!(pass.pushed, Vec::<Value>::new());
        assert_eq!(device.incident_codes(), ["rollback"]);
    }
}

#[test]
fn an_unlink_reads_the_note_again_once_its_other_folder_shows_a_removal() {
    relink_past_the_removal(DocumentLinkSetOp::Unlink, true);
}

#[test]
fn an_unlink_is_not_signed_for_a_note_that_the_server_holds_back() {
    relink_past_the_removal(DocumentLinkSetOp::Unlink, false);
}

#[test]
fn a_link_reads_the_note_again_once_its_new_folder_shows_a_removal() {
    relink_past_the_removal(DocumentLinkSetOp::Link, true);
}

#[test]
fn a_link_is_not_signed_for_a_note_that_the_server_holds_back() {
    relink_past_the_removal(DocumentLinkSetOp::Link, false);
}

#[test]
fn an_unlink_is_left_for_later_while_its_folders_go_on_changing() {
    let nested = Nested::new();
    let mut device = Device::new(&nested.alice, &[&nested.alice]);
    let reads = Cell::new(0);
    // Each time, the folder below is one state further than the note was.
    let folder = || nested.below[reads.get()].clone();
    let pass = device.relink_with(DocumentLinkSetOp::Unlink, folder, || {
        nested.served(DocumentLinkSetOp::Unlink, reads.replace(reads.get() + 1))
    });
    let err = pass.result.unwrap_err();
    assert!(err.is_transient_failure(), "{err}");
    // The one that the note was read too early for, not the one that showed it.
    let behind =
        matches!(&err, SyncError::RecipientBehind(Recipient::Folder(id)) if id == "ctr-root");
    assert!(behind, "{err}");
    assert_eq!(pass.pushed, Vec::<Value>::new());
    assert_eq!(reads.get(), 3);
}

/// Bob may only read the folder that the note is in when the note is read. Alice lets
/// him write there before he has the folder below it, which shows that.
#[test]
fn a_link_is_not_denied_over_access_that_was_given_after_the_note_was_read() {
    let mut folder = Folder::new();
    let (alice, bob) = (twin(&folder.alice), twin(&folder.bob));
    let reader = folder.shared_with_bob("read");
    let (rng, write) = (&mut folder.rng, "write");
    let (writer, _) = share_container_at(rng, &reader, &alice, &bob, write, SIGNED_AT);
    let below = folder_in(&mut TestRng(41), &reader, "ctr-below", &alice);
    let below = rebase_container_writer_projection(&below, &writer).unwrap();

    let mut device = Device::new(&bob, &[&alice, &bob]);
    seed_founder(&mut device.storage, ORG, "alice");
    let reads = Cell::new(0);
    let (op, target) = (DocumentLinkSetOp::Link, || below.clone());
    let pass = device.relink_with(op, target, || {
        let is_first = reads.replace(reads.get() + 1) == 0;
        let now = if is_first { &reader } else { &writer };
        document_made_in(&alice, &[&reader], &[now])
    });
    assert!(pass.result.is_ok(), "{:?}", pass.result);
    assert_eq!((pass.pushed.len(), reads.get()), (1, 2));
}
