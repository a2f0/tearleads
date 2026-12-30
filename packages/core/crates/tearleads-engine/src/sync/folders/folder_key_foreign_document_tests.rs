//! A note that an earlier version held for somebody else's document: who created the
//! document is looked at before the outdated key of its folder is renewed.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, get_document};

use super::fixture::{DOCUMENT, NOTE, Removed, SUB, served_in};
use super::repair_tests::sync_the_note;
use super::server_fixture::{Sent, Server, sync_the_file};
use crate::sync::runner::executor_doc_adopt_cleanup::is_foreign_document_create_failure;

/// A pass over Alice's note as `DOCUMENT`, which she or Bob has created. It has text to send,
/// or a file. Returns what was sent, and the note afterwards.
fn sync_as_document(held: Option<&str>, is_theirs: bool, is_file: bool) -> (Sent, DocumentRecord) {
    let mut case = Removed::new();
    case.write_note(held, SUB);
    // A purge had given the note this id, so only Alice can have created the document.
    let sql = "UPDATE documents SET recovery_document_id = ?1".to_owned();
    let bindings = vec![SqlValue::Text(DOCUMENT.to_owned())];
    let _ = case.world.db.exec(&SqlQuery { sql, bindings }).unwrap();

    let (alice, bob) = (&case.world.alice, &case.world.bob);
    let creator = if is_theirs { bob } else { alice };
    let document = Removed::document_by(creator, &case.made_in);
    let document = served_in(&document, &case.stale);
    let server = Server::of(&[&case.stale], Some(&document));
    let lane = case.lane();
    let sent = if is_file {
        case.nothing_queued();
        let mut blobs = case.attach_file();
        case.run(lane, &server, |l| sync_the_file(l, &mut blobs))
    } else {
        case.run(lane, &server, sync_the_note)
    };
    let note = get_document(&mut case.world.db, "documents", NOTE).unwrap();
    (sent, note.unwrap())
}

/// The pass read the document, sent nothing, and ended without an error.
fn assert_only_read(sent: &Sent, label: &str) {
    assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
    let steps = sent.steps();
    assert!(
        steps.contains(&"/documents/writer-projections/query"),
        "{label}"
    );
    let is_read = |step: &&str| step.ends_with("/writer-projections/query");
    assert!(steps.iter().all(is_read), "{label}");
}

/// A pass with text to send renews the key, and so does one with a file. Alice may renew
/// it, and does so for a note of her own.
#[test]
fn a_strangers_document_renews_no_outdated_folder_key() {
    for (is_theirs, is_file) in [(false, false), (false, true), (true, false), (true, true)] {
        let (sent, note) = sync_as_document(Some(DOCUMENT), is_theirs, is_file);
        let label = format!("theirs {is_theirs}, file {is_file}: {:?}", sent.steps());
        let renewals = sent.bodies("/containers/ctr-sub/rekey").len();
        assert_eq!(renewals, usize::from(!is_theirs), "{label}");
        let is_freed = is_foreign_document_create_failure(&note.sync_failure);
        assert_eq!(is_freed, is_theirs, "{label}");
        assert_eq!(note.document_id.is_none(), is_theirs, "{label}");
        if is_theirs {
            assert_only_read(&sent, &label);
        }
    }
}

/// The note was freed from Bob's document, and Alice has moved it since, so it waits for a
/// create of its own. A pass that was asked for before still names Bob's document. Without the
/// check it renews the key of the folder and sends the text into that document.
#[test]
fn a_pass_asked_for_before_a_note_was_freed_and_moved_sends_nothing() {
    for is_file in [false, true] {
        let (sent, note) = sync_as_document(None, true, is_file);
        let label = format!("file {is_file}: {:?}", sent.steps());
        assert_only_read(&sent, &label);
        assert_eq!(note.document_id, None, "{label}");
        assert_eq!(note.sync_failure, DocumentSyncFailure::None, "{label}");
    }
}
