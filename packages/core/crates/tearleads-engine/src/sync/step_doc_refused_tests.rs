//! Bob may no longer write to a note while an edit of his waits to be sent.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use super::step_doc_refused::may_write;
use super::step_doc_refused_fixtures::{ALICES, BOBS, Note};
use super::step_repair_stale_tests::lane_of;

/// Alice first let Bob write, and then only read. Returns both states.
fn lowered(note: &mut Note) -> (Value, Value) {
    let created = note.folder.created.clone();
    let write = note.share(&created, "write");
    let read = note.share(&write, "read");
    (write, read)
}

#[test]
fn newer_text_arrives_although_the_waiting_edit_may_not_be_sent() {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let served = note.at(&read);
    note.alice_writes(&served);
    let outcome = note.sync(&[&served], true);
    outcome.result.unwrap();
    assert_eq!(outcome.sent, [] as [Value; 0], "the edit was sent");
    // The access is read once more before the edit counts as refused.
    assert_eq!(outcome.folder_reads, 2);
    note.assert_edit_kept("first pass");
    assert_eq!(note.device.incident_codes(), [] as [String; 0]);

    // It stays like this from pass to pass, and nothing discards the edit.
    for pass in 0..3 {
        let outcome = note.sync(&[&served], true);
        outcome.result.unwrap();
        assert_eq!(outcome.sent, [] as [Value; 0], "{pass}");
        note.assert_edit_kept("later pass");
    }
}

/// A note whose edit was held while Bob could only read, followed by Alice giving
/// him `"write"` again. Returns the note and its newly served projection.
fn restored_after_refusal() -> (Note, Value) {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let served = note.at(&read);
    note.alice_writes(&served);
    note.sync(&[&served], true).result.unwrap();
    note.assert_edit_kept("while he may only read");

    let write = note.share(&read, "write");
    let served = note.at(&write);
    (note, served)
}

#[test]
fn the_edit_is_sent_and_the_reason_goes_once_the_user_may_write_again() {
    let (mut note, served) = restored_after_refusal();
    let outcome = note.sync(&[&served], false);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.device.queued(), 0);
    assert_eq!(note.stored_reason(), None);
    let text = note.text();
    assert!(text.contains(ALICES) && text.contains(BOBS), "{text}");
}

/// The device still has the folder as it was before Alice let Bob write again.
#[test]
fn access_that_came_back_is_noticed_before_the_edit_counts_as_refused() {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let write = note.share(&read, "write");
    let (before, now) = (note.at(&read), note.at(&write));
    note.alice_writes(&now);
    let outcome = note.sync(&[&before, &now], false);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.device.queued(), 0);
    assert_eq!(note.stored_reason(), None);
    assert!(note.text().contains(ALICES));
}

/// The device has the folder as it was while Bob could write. The server refuses
/// the edit, and the folder that Alice signed since bears it out.
#[test]
fn a_refusal_that_the_signed_folder_bears_out_is_stored() {
    let mut note = Note::new();
    let (write, read) = lowered(&mut note);
    let (before, now) = (note.at(&write), note.at(&read));
    note.alice_writes(&now);
    let outcome = note.sync(&[&before, &now], true);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    note.assert_edit_kept("refused");
}

/// A 403 is only the server's word. The folder that Alice signed lets Bob write, so
/// nobody is asked to discard the edit, and it is tried again.
#[test]
fn a_refusal_that_the_signed_folder_contradicts_is_not_stored() {
    let mut note = Note::new();
    let created = note.folder.created.clone();
    let write = note.share(&created, "write");
    let served = note.at(&write);
    note.alice_writes(&served);
    for pass in 0..2 {
        let outcome = note.sync(&[&served], true);
        assert!(outcome.is_refused(), "{pass}: {:?}", outcome.result);
        assert_eq!(outcome.sent.len(), 1, "{pass}");
        assert_eq!(note.stored_reason(), None, "{pass}");
        assert_eq!(note.device.queued(), 1, "{pass}");
        assert!(note.text().contains(ALICES), "{pass}: the text is missing");
    }

    let outcome = note.sync(&[&served], false);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.device.queued(), 0);
}

/// Alice lets Bob write again, and the server goes on refusing. The reason that was
/// right before must not go on asking him to discard his edit.
#[test]
fn a_stored_reason_goes_once_the_signed_folder_contradicts_it() {
    let (mut note, served) = restored_after_refusal();
    let outcome = note.sync(&[&served], true);
    assert!(outcome.is_refused(), "{:?}", outcome.result);
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.stored_reason(), None);
    assert_eq!(note.device.queued(), 1);
}

/// Nothing changes for somebody who may write: no second read of the folder.
#[test]
fn an_edit_of_someone_who_may_write_costs_no_further_read() {
    let mut note = Note::new();
    let created = note.folder.created.clone();
    let write = note.share(&created, "write");
    let served = note.at(&write);
    let outcome = note.sync(&[&served], false);
    outcome.result.unwrap();
    assert_eq!((outcome.sent.len(), outcome.folder_reads), (1, 1));
}

/// The server says which folders of a note the user cannot open. If it names the one
/// that lets them write there, the verified folder counts, and not the list it is in.
#[test]
fn a_folder_counts_whichever_list_the_server_puts_it_in() {
    let mut note = Note::new();
    let (write, read) = lowered(&mut note);
    let lane = lane_of(&note.folder.bob);
    let served = note.at(&read);
    for (opened, not_opened, allowed) in [
        (vec![&read], vec![], false),
        (vec![&write], vec![], true),
        (vec![&read], vec![&write], true),
        (vec![], vec![&read], false),
    ] {
        let mut served = served.clone();
        served["authorizingContainerPaths"] = json!(opened);
        served["linkedContainerPublicPaths"] = json!(not_opened);
        assert_eq!(may_write(&lane, &served).unwrap(), allowed);
    }
}
