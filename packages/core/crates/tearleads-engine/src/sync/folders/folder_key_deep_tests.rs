//! A document in folders below the one that Bob was removed from: one pass renews
//! every folder above it, from the top down, and then writes.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intent_ops::new_container_move_intent;
use tearleads_client::repos::intents::upsert_local_intent;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync::tests::fixtures::served_folder::leaf_kek;
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::test_support::{TestRng, seed_container};

use super::fixture::{DOCUMENT, HOME, NOTE, Removed, SUB, epoch_id, served_in};
use super::repair_tests::sync_the_note;
use super::server_fixture::{Sent, Server, sync_the_file};
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};

const DOCUMENTS: &str = "/documents/writer-projections/query";
const FOLDERS: &str = "/containers/writer-projections/query";
const BELOW_SUB: [&str; 2] = ["ctr-deep", "ctr-deeper"];

/// Folders inside each other, as an honest server has them, and `DOCUMENT` in the
/// last one.
struct Nested {
    folders: Vec<Value>,
    document: Value,
}

impl Nested {
    /// `below` are in `SUB`, the first one in it and each other one in the one
    /// before. `shared` is what becomes of each when it is made.
    fn new(case: &Removed, below: &[&str], shared: impl Fn(Value) -> Value) -> Self {
        let mut folders = vec![case.made_in.clone()];
        for (seed, id) in (95..).zip(below) {
            let parent = folders.last().unwrap();
            folders.push(shared(folder_in(
                &mut TestRng(seed),
                parent,
                id,
                &case.world.alice,
            )));
        }
        let document = case.document_in(folders.last().unwrap());
        Self { folders, document }.under(&case.stale)
    }

    /// The same below `sub`.
    fn under(mut self, sub: &Value) -> Self {
        self.folders[0] = sub.clone();
        for folder in &mut self.folders[1..] {
            *folder = rebase_container_writer_projection(folder, sub).unwrap();
        }
        self.document = served_in(&self.document, self.folders.last().unwrap());
        self
    }

    fn server(&self, others: &[&Value]) -> Server {
        let folders: Vec<&Value> = self.folders.iter().chain(others.iter().copied()).collect();
        Server::of(&folders, Some(&self.document))
    }
}

/// Sends the edit, or the file, of a note in `folder`.
fn write_to(case: &mut Removed, server: &Server, folder: &str, file: bool) -> Sent {
    case.write_note(Some(DOCUMENT), folder);
    let mut blobs = case.attach_file();
    if file {
        case.nothing_queued();
    }
    let lane = case.lane();
    case.run(lane, server, |l| {
        if file {
            sync_the_file(l, &mut blobs)
        } else {
            sync_the_note(l)
        }
    })
}

/// What was asked and renewed before the edit or the file was sent.
fn before_the_write(sent: &Sent) -> Vec<&str> {
    let steps = sent.steps().into_iter();
    let write = |step: &&str| step.ends_with("/sync") || step.contains("/blobs");
    steps
        .take_while(|step| !write(step))
        .filter(|step| !step.ends_with("/attachments"))
        .collect()
}

/// The one request that carries the edit, or binds the file. The server takes the
/// edit, and answers with an error once it has the file.
fn the_write<'a>(sent: &'a Sent, file: bool, label: &str) -> &'a Value {
    let mut writes = if file {
        sent.bodies("/attachment-bindings")
    } else {
        let mut edits = sent.bodies("/sync");
        edits.retain(|body| body["outgoingUpdates"][0].is_object());
        edits
    };
    assert_eq!(sent.result.is_ok(), !file, "{label}: {:?}", sent.result);
    assert_eq!(writes.len(), 1, "{label}: {:?}", sent.steps());
    writes.remove(0)
}

fn rekeys(sent: &Sent) -> Vec<&str> {
    let mut steps = sent.steps();
    steps.retain(|step| step.ends_with("/rekey"));
    steps
}

/// That `folder` has the key that a document's key is wrapped for in `bundle`.
fn assert_for_the_key_of(server: &Server, folder: &str, bundle: &Value) {
    let now = epoch_id(leaf_kek(&server.folder(&json!(folder))));
    let targets = bundle["targets"].as_array().unwrap();
    let target = targets
        .iter()
        .find(|target| target["containerId"] == folder);
    assert_eq!(
        target.unwrap()["containerKeyEpochId"],
        json!(now),
        "{folder}"
    );
}

#[test]
fn one_pass_renews_every_folder_down_to_the_document() {
    let (sub, deep, deeper) = (
        "/containers/ctr-sub/rekey",
        "/containers/ctr-deep/rekey",
        "/containers/ctr-deeper/rekey",
    );
    let costs: [&[&str]; 3] = [
        // Only the folder of the document is outdated.
        &[DOCUMENTS, FOLDERS, sub, FOLDERS, DOCUMENTS],
        &[
            DOCUMENTS, FOLDERS, FOLDERS, sub, FOLDERS, deep, FOLDERS, DOCUMENTS,
        ],
        &[
            DOCUMENTS, FOLDERS, FOLDERS, sub, FOLDERS, FOLDERS, deep, FOLDERS, deeper, FOLDERS,
            DOCUMENTS,
        ],
    ];
    for (below, steps) in costs.into_iter().enumerate() {
        for file in [false, true] {
            let label = format!("{below} folders below SUB, file {file}");
            let mut case = Removed::new();
            let nested = Nested::new(&case, &BELOW_SUB[..below], |folder| folder);
            let leaf = nested.document["authorizingContainerPaths"][0]["containerId"].clone();
            let leaf = leaf.as_str().unwrap();
            let server = nested.server(&[]);
            let sent = write_to(&mut case, &server, leaf, file);
            assert_eq!(before_the_write(&sent), steps, "{label}: {:?}", sent.result);
            let written = the_write(&sent, file, &label);
            assert_for_the_key_of(&server, leaf, &written["contentKeyBundle"]);
        }
    }
}

#[test]
fn current_folders_cost_no_request() {
    for file in [false, true] {
        let mut case = Removed::new();
        let sub = folder_in(
            &mut TestRng(93),
            &case.world.current,
            SUB,
            &case.world.alice,
        );
        case.made_in = sub.clone();
        case.stale = sub;
        let nested = Nested::new(&case, &BELOW_SUB, |folder| folder);
        let sent = write_to(&mut case, &nested.server(&[]), BELOW_SUB[1], file);
        assert_eq!(before_the_write(&sent), [DOCUMENTS], "{:?}", sent.result);
        assert_eq!(rekeys(&sent), Vec::<&str>::new());
        let _ = the_write(&sent, file, "current folders");
    }
}

/// The folders below would be open to Carol, but the key above them comes first.
#[test]
fn nothing_below_a_folder_that_its_writer_cannot_renew_gets_a_key() {
    for may_read_sub in [false, true] {
        let label = format!("may read SUB {may_read_sub}");
        let mut case = if may_read_sub {
            Removed::shared_since()
        } else {
            Removed::new()
        };
        let (alice, carol) = (&case.world.alice, &case.world.carol);
        let nested = Nested::new(&case, &BELOW_SUB, |folder| {
            let rng = &mut SplitMixRng(0xCA01);
            share_container_at(rng, &folder, alice, carol, "write", NOW).0
        });
        case.write_note(Some(DOCUMENT), BELOW_SUB[1]);
        let mut server = nested.server(&[]);
        if !may_read_sub {
            server = server.closing(SUB);
        }
        let lane = case.lane_for(&case.world.carol);
        let sent = case.run(lane, &server, sync_the_note);
        match &sent.result {
            Err(SyncError::ContainerKekRepairInaccessible { container_id }) => {
                assert_eq!(container_id, SUB, "{label}");
            }
            other => panic!("{label}: {other:?}: {:?}", sent.steps()),
        }
        assert_eq!(sent.steps(), [DOCUMENTS, FOLDERS, FOLDERS], "{label}");
        let queued = list_queued_history_updates(&mut case.world.db, "documents", NOTE).unwrap();
        assert_eq!(queued.len(), 1, "{label}: the work was lost");
    }
}

/// The edit and the file stay here until the move is settled, so no key is needed yet.
#[test]
fn what_waits_for_a_move_of_its_folder_renews_no_key() {
    for file in [false, true] {
        let mut case = Removed::new();
        let nested = Nested::new(&case, &BELOW_SUB, |folder| folder);
        let (id, from, at) = ("move".to_owned(), "ctr-root".to_owned(), NOW.to_owned());
        let waiting = new_container_move_intent(&id, SUB, HOME, from, false, at, NOW);
        upsert_local_intent(&mut case.world.db, &waiting).unwrap();
        seed_container(&mut case.world.db, BELOW_SUB[0], "org-1", Some(SUB), false);
        seed_container(
            &mut case.world.db,
            BELOW_SUB[1],
            "org-1",
            Some(BELOW_SUB[0]),
            false,
        );

        let sent = write_to(&mut case, &nested.server(&[]), BELOW_SUB[1], file);
        sent.result.as_ref().unwrap();
        assert_eq!(rekeys(&sent), Vec::<&str>::new());
        let mut edits = sent.bodies("/sync");
        edits.retain(|body| body["outgoingUpdates"][0].is_object());
        assert!(edits.is_empty(), "{:?}", sent.steps());
        assert!(!sent.steps().iter().any(|step| step.contains("/blobs")));
        let db = &mut case.world.db;
        assert_eq!(list_pending_attachments(db, NOTE).unwrap().len(), 1);
        let queued = list_queued_history_updates(db, "documents", NOTE).unwrap();
        assert_eq!(queued.len(), usize::from(!file));
    }
}

/// The link gives the document a new key, which every folder it is in has to get.
#[test]
fn a_link_renews_the_folders_that_the_document_is_in_already() {
    let mut case = Removed::new();
    let nested = Nested::new(&case, &BELOW_SUB, |folder| folder);
    let server = nested.server(&[&case.world.other.writer_projection]);
    let sent = case.run(case.lane(), &server, |l| {
        let mut ports = crate::sync::MutationPorts::new(
            l.exec,
            l.db,
            l.client,
            &PureRustBulkCrypto,
            l.rng,
            l.held,
        );
        mutate_document_link_set(&mut ports, DOCUMENT, HOME, DocumentLinkSetOp::Link, NOW).map(drop)
    });
    let renewed = [SUB, BELOW_SUB[0], BELOW_SUB[1]].map(|id| format!("/containers/{id}/rekey"));
    sent.result.as_ref().unwrap();
    assert_eq!(rekeys(&sent), renewed);
    let bundle = &sent.bodies("/link")[0]["contentKeyBundle"];
    for folder in [HOME, BELOW_SUB[1]] {
        assert_for_the_key_of(&server, folder, bundle);
    }
}
