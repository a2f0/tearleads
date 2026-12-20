//! A note in a folder that is deleted for good can be in another folder as well.
//! It is taken out of the first and gets a new key, wrapped for the other one. If
//! this user cannot see to that, the note is kept and the rest is still deleted.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, get_document_projection, list_document_container_links,
    replace_document_container_links, upsert_document_projection,
};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    PurgeContainerOutcome, purge_container_tree_remote, rebase_container_writer_projection,
    selection_for_remote_purge,
};
use crate::sync_container_query_helpers::share_container_at;
use crate::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync_container_test_helpers::SplitMixRng;
use crate::test_support::{TestRng, seed_container};

use super::super::document_link_set::DocumentLinkSetOp;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::purge_run::PurgeRun;
use super::fixture::{DOCUMENT, HOME, NOTE, Removed, SUB, device_from_before};
use super::public_path_tests::relinked;
use super::server_fixture::{Sent, Server};

const BIN: &str = "ctr-bin";
const DEEP: &str = "ctr-deep";
/// A note in `BIN` that was never sent. Its turn comes after `NOTE`.
const AFTER: &str = "note-2";

/// `NOTE` is in `BIN` and in `DEEP`, which is in `SUB`. Carol may write in both,
/// and cannot open `SUB`.
struct TwoFolders {
    case: Removed,
    bin: Value,
    deep: Value,
    document: Value,
}

impl TwoFolders {
    /// `carol_in_deep` is what Carol may do in `DEEP`.
    fn new(carol_in_deep: &str) -> Self {
        let mut case = Removed::new();
        let (alice, carol) = (&case.world.alice, &case.world.carol);
        let rng = &mut SplitMixRng(0xB1);
        let home = &case.world.other.writer_projection;
        let bin = folder_in(&mut TestRng(95), home, BIN, alice);
        let (bin, _) = share_container_at(rng, &bin, alice, carol, "write", NOW);
        let deep = folder_in(&mut TestRng(94), &case.made_in, DEEP, alice);
        let (deep, _) = share_container_at(rng, &deep, alice, carol, carol_in_deep, NOW);
        let document = case.document_in(&bin);
        let link = (DocumentLinkSetOp::Link, DEEP);
        let document = relinked(&mut case, document, &[&bin, &deep], link);
        Self {
            case,
            bin,
            deep,
            document,
        }
    }

    /// The folder above `DEEP` has not followed the new key of `ROOT` yet.
    fn outdated(mut self) -> Self {
        self.deep = rebase_container_writer_projection(&self.deep, &self.case.stale).unwrap();
        self.document["authorizingContainerPaths"] = json!([self.bin, self.deep]);
        self
    }

    /// Deletes `BIN` for good, with both notes in it, through the real workflow.
    fn delete_bin(
        &mut self,
        lane: DefaultSyncLaneExecutor,
        server: &Server,
    ) -> (Sent, Option<PurgeContainerOutcome>) {
        let case = &mut self.case;
        seed_container(&mut case.world.db, BIN, "org-1", Some(HOME), false);
        seed_container(&mut case.world.db, DEEP, "org-1", Some(SUB), false);
        case.write_note(Some(DOCUMENT), BIN);
        case.nothing_queued();
        let db = &mut case.world.db;
        replace_document_container_links(db, DOCUMENT, &[BIN, DEEP], NOW).unwrap();
        let after = DocumentProjectionRecord {
            local_id: AFTER.to_owned(),
            document_id: None,
            container_id: Some(BIN.to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: "After".to_owned(),
            updated_at: NOW.to_owned(),
        };
        upsert_document_projection(db, &after, "", None).unwrap();
        delete_for_good(case, lane, server, BIN)
    }

    fn shows(&mut self, local_id: &str) -> bool {
        let db = &mut self.case.world.db;
        get_document_projection(db, local_id).unwrap().is_some()
    }
}

fn delete_for_good(
    case: &mut Removed,
    lane: DefaultSyncLaneExecutor,
    server: &Server,
    folder: &str,
) -> (Sent, Option<PurgeContainerOutcome>) {
    let mut outcome = None;
    let sent = case.run(lane, server, |l| {
        let selection = selection_for_remote_purge(l.db, folder, false)?;
        let run = PurgeRun::new(selection.unwrap());
        let aes = &PureRustBulkCrypto;
        outcome = Some(purge_container_tree_remote(
            l.exec, l.db, l.client, aes, l.rng, l.held, &run, 24, NOW,
        )?);
        Ok(())
    });
    (sent, outcome)
}

fn writes(sent: &Sent) -> Vec<&str> {
    let mut steps = sent.steps();
    steps.retain(|step| !step.ends_with("/writer-projections/query"));
    steps
}

/// The note is read once, whether this device went by an older head before or not.
/// A run reserves eight requests for a note, and the rest counts against it too.
fn assert_read_once(label: &str, sent: &Sent) {
    let mut steps = sent.steps();
    steps.retain(|step| *step == "/documents/writer-projections/query");
    assert_eq!(steps.len(), 1, "{label}: {:?}", sent.steps());
    assert!(sent.steps().len() <= 8, "{label}: {:?}", sent.steps());
}

/// `NOTE` stays where it was, and the rest of the deletion is done.
fn assert_only_the_note_is_kept(
    label: &str,
    two: &mut TwoFolders,
    (sent, outcome): (Sent, Option<PurgeContainerOutcome>),
) {
    sent.result.as_ref().expect(label);
    let outcome = outcome.unwrap();
    assert_eq!(outcome.kept_document_count, 1, "{label}");
    assert_eq!(outcome.purged_document_count, 1, "{label}");
    assert_eq!(outcome.unlinked_document_count, 0, "{label}");
    assert_eq!(outcome.kept_container_ids, [BIN], "{label}");
    assert!(outcome.not_reached.is_none(), "{label}: it would go on");
    assert!(two.shows(NOTE) && !two.shows(AFTER), "{label}");
    let links = list_document_container_links(&mut two.case.world.db, DOCUMENT).unwrap();
    assert_eq!(links, [BIN, DEEP], "{label}");
    let changed = |step: &&str| step.ends_with("/unlink") || step.ends_with("/purge");
    assert!(!sent.steps().iter().any(changed), "{label}");
}

#[test]
fn a_note_is_kept_if_its_other_folder_needs_a_key_that_this_user_cannot_make() {
    for label in ["nothing is held", "the same head is held"] {
        let mut two = TwoFolders::new("write").outdated();
        let server = Server::of(&[&two.bin, &two.deep], Some(&two.document)).closing(SUB);
        let mut lane = two.case.lane_for(&two.case.world.carol);
        if label == "the same head is held" {
            lane.prime_verified_doc_projection(DOCUMENT.to_owned(), two.document.clone());
        }
        let done = two.delete_bin(lane, &server);
        assert_read_once(label, &done.0);
        assert_only_the_note_is_kept(label, &mut two, done);
    }
}

#[test]
fn a_note_is_kept_if_too_many_folders_would_need_a_new_key() {
    let mut two = TwoFolders::new("write").outdated();
    let folders = [&two.bin, &two.deep, &two.case.stale];
    let server = Server::of(&folders, Some(&two.document)).crowded();
    let lane = two.case.lane();
    let done = two.delete_bin(lane, &server);
    assert_only_the_note_is_kept("more than one change may renew", &mut two, done);
}

#[test]
fn a_note_is_kept_if_this_user_may_only_read_it_elsewhere() {
    let mut two = TwoFolders::new("read");
    two.case.world.db = device_from_before();
    let server = Server::of(&[&two.bin, &two.deep], Some(&two.document));
    let lane = two.case.lane_for(&two.case.world.carol);
    let done = two.delete_bin(lane, &server);
    assert_only_the_note_is_kept("Carol may only read DEEP", &mut two, done);
}

/// The same deletion if nothing stands in its way.
#[test]
fn a_note_leaves_the_deleted_folder_if_its_other_folder_is_current() {
    let mut two = TwoFolders::new("write");
    two.case.world.db = device_from_before();
    let server = Server::of(&[&two.bin, &two.deep], Some(&two.document));
    let lane = two.case.lane_for(&two.case.world.carol);
    let (sent, outcome) = two.delete_bin(lane, &server);
    sent.result.as_ref().unwrap();
    let outcome = outcome.unwrap();
    assert_eq!(outcome.unlinked_document_count, 1);
    assert_eq!(outcome.kept_document_count, 0);
    assert_eq!(outcome.deleted_container_ids, [BIN]);
}

/// This device still holds the note as it was in `DEEP`. The note was taken out of
/// there before `DEEP` was deleted, so the server's head says that it can go.
#[test]
fn a_note_is_read_again_if_its_other_folder_was_deleted_meanwhile() {
    let mut two = TwoFolders::new("write");
    let folders = [two.bin.clone(), two.deep.clone()];
    let unlink = (DocumentLinkSetOp::Unlink, DEEP);
    let held = two.document.clone();
    let left = relinked(&mut two.case, held, &[&folders[0], &folders[1]], unlink);
    let mut two = two.outdated();
    let server = Server::of(&[&two.bin], Some(&left));
    let mut lane = two.case.lane();
    lane.prime_verified_doc_projection(DOCUMENT.to_owned(), two.document.clone());
    let (sent, outcome) = two.delete_bin(lane, &server);
    sent.result.as_ref().unwrap();
    let outcome = outcome.unwrap();
    assert_eq!(outcome.purged_document_count, 2, "{:?}", sent.steps());
    assert_eq!(outcome.kept_document_count, 0);
    assert_eq!(outcome.deleted_container_ids, [BIN]);
    let purge = format!("/documents/{DOCUMENT}/purge");
    assert_eq!(writes(&sent)[0], purge);
    assert_read_once("DEEP was deleted", &sent);
}

/// Deleting a folder encrypts nothing, so it needs no key.
#[test]
fn an_empty_folder_goes_without_the_key_that_the_one_above_needs() {
    let mut two = TwoFolders::new("write").outdated();
    seed_container(&mut two.case.world.db, DEEP, "org-1", Some(SUB), false);
    let server = Server::of(&[&two.deep, &two.case.stale], None).closing(SUB);
    let lane = two.case.lane_for(&two.case.world.carol);
    let (sent, outcome) = delete_for_good(&mut two.case, lane, &server, DEEP);
    sent.result.as_ref().unwrap();
    assert_eq!(outcome.unwrap().deleted_container_ids, [DEEP]);
    let deletion = format!("/containers/{DEEP}?requiredAncestorId={SUB}");
    assert_eq!(sent.steps(), [deletion.as_str()]);
}
