//! What a listing may say about the places of a note, and what stays as it was.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::{
    clear_container_tombstone_if_generation, get_container_tombstone,
    quarantine_containers_discovery,
};
use tearleads_client::repos::documents::{
    delete_document_local_records, find_document_by_server_id, replace_document_container_links,
};
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;

use super::asks_when_opened;
use super::evidence::MAX_REFUSED_HEAD_READS;
use super::evidence::PlacementEvidence::{Claimed, Disputed, Hidden};
use super::fixtures::{Device, HOME, NONE, Note, OTHER, after, heads_of, refuses, shown};
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::runner::executor_doc_adopt_tests::park_move_as_denied;
use crate::sync::step_projection_checkpoints::advance_document_manifest_checkpoint;
use crate::test_support::seed_container;

/// The epoch, the hash and the access level that the device has for the note.
fn state(device: &mut Device, note: &Note) -> (i64, Option<String>, String) {
    let row = device.record(note);
    (
        row.access_epoch,
        row.access_state_hash,
        row.effective_access_level,
    )
}

#[test]
fn a_known_head_with_other_folders_and_another_level_changes_nothing() {
    let mut device = Device::new();
    device.set_level(HOME, "read");
    let note = device.note("doc-1");
    let before = state(&mut device, &note);
    assert_eq!(before.2, "read");
    let mut row = note.row(note.head());
    row.linked_container_ids = vec![OTHER.to_owned(), HOME.to_owned()];
    // A folder that the note is not in makes the device ask, and no more.
    for (folder, asks) in [(HOME, &[][..]), (OTHER, &["doc-1"])] {
        let listed = device.list(folder, std::slice::from_ref(&row), &[]);
        assert_eq!(listed.discovered_document_ids, NONE);
        assert_eq!(listed.unplaced_document_ids, asks);
    }
    let db = &mut device.world.db;
    let _ = recompute_documents_effective_access_for_server_ids(db, &["doc-1"]).unwrap();
    assert_eq!(device.links(&note), [HOME]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    assert_eq!(state(&mut device, &note), before);

    let run = device.run(1, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.evidence(&note), []);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
}

#[test]
fn another_head_owes_a_read_and_moves_nothing_until_then() {
    let mut device = Device::new();
    device.set_level(HOME, "read");
    let note = device.note("doc-1");
    let before = state(&mut device, &note);
    let mut row = note.row(note.head());
    row.current_access_epoch = 2;
    "forged".clone_into(&mut row.current_access_state_hash);
    row.linked_container_ids = vec![OTHER.to_owned()];
    let listed = device.list(OTHER, &[row], &[]);
    assert_eq!(listed.discovered_document_ids, ["doc-1"]);
    assert!(device.owes_read(&note));
    // That read finds out about the folder as well.
    assert_eq!(listed.unplaced_document_ids, NONE);
    assert_eq!(device.links(&note), [HOME]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    assert_eq!(state(&mut device, &note), before);
}

#[test]
fn a_tombstone_hides_a_note_in_one_of_its_folders() {
    let mut device = Device::new();
    let note = device.note_in_both("doc-1");
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
    let before = state(&mut device, &note);
    let listed = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    assert_eq!(listed.unplaced_document_ids, ["doc-1"]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(
        device.evidence(&note),
        [(HOME.to_owned(), Hidden { attempts: 0 })]
    );
    // Only a head takes the folder and what the user may do there away.
    assert_eq!(device.links(&note), [OTHER, HOME]);
    assert_eq!(state(&mut device, &note), before);

    // The same tombstone again, or an older one, asks for nothing.
    for minutes in [1, 0] {
        let listed = device.list(HOME, &[], &[note.tombstone(HOME, minutes)]);
        assert_eq!(listed.unplaced_document_ids, NONE);
    }
    // Nor is a newer row of the folder that still shows the note an answer to it.
    let mut row = note.row(note.head());
    row.updated_at = after(2);
    let _ = device.list(OTHER, &[row], &[]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
}

#[test]
fn a_note_that_no_folder_shows_is_in_recovery_until_it_is_listed_again() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let before = state(&mut device, &note);
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 5)]);
    assert_eq!(device.shown(&note), shown(&[], None));
    assert_eq!(device.links(&note), [HOME]);
    assert_eq!(state(&mut device, &note), before);
    assert!(asks_when_opened(&mut device.world.db, &note.id).unwrap());

    // An older row is no answer to the tombstone.
    let mut row = note.row(note.head());
    row.updated_at = after(4);
    let _ = device.list(HOME, std::slice::from_ref(&row), &[]);
    assert_eq!(device.shown(&note), shown(&[], None));
    // Nor is a row of another folder.
    row.updated_at = after(6);
    row.linked_container_ids = vec![HOME.to_owned(), OTHER.to_owned()];
    let _ = device.list(OTHER, std::slice::from_ref(&row), &[]);
    assert_eq!(device.shown(&note), shown(&[], None));

    let _ = device.list(HOME, &[row], &[]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    assert_eq!(
        device.evidence(&note),
        [(OTHER.to_owned(), Claimed { attempts: 0 })]
    );
    let _ = device.run(1, heads_of(&[&note]));
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    assert_eq!(device.evidence(&note), []);
    assert!(!asks_when_opened(&mut device.world.db, &note.id).unwrap());
}

#[test]
fn a_row_that_is_as_new_as_the_tombstone_beside_it_wins() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let mut row = note.row(note.head());
    row.updated_at = after(5);
    let _ = device.list(HOME, std::slice::from_ref(&row), &[note.tombstone(HOME, 5)]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    let _ = device.list(HOME, &[row], &[note.tombstone(HOME, 6)]);
    assert_eq!(device.shown(&note), shown(&[], None));
}

#[test]
fn a_tombstone_for_a_folder_that_the_note_is_not_in_does_nothing() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let listed = device.list(OTHER, &[], &[note.tombstone(OTHER, 1)]);
    assert_eq!(listed.unplaced_document_ids, NONE);
    assert_eq!(device.links(&note), [HOME]);
    assert_eq!(device.evidence(&note), []);
}

#[test]
fn a_new_note_is_shown_only_in_the_folder_that_lists_it() {
    let mut device = Device::new();
    device.set_level(HOME, "read");
    let note = device.unread_note("doc-1");
    let mut row = note.row(note.head());
    row.linked_container_ids = vec![HOME.to_owned(), OTHER.to_owned()];
    row.current_access_epoch = 9;
    let listed = device.list(HOME, std::slice::from_ref(&row), &[]);
    assert_eq!(listed.discovered_document_ids, ["doc-1"]);
    let db = &mut device.world.db;
    let shell = find_document_by_server_id(db, "documents", "doc-1").unwrap();
    let shell = shell.unwrap();
    // What the listing says about the head is not taken for the head.
    assert_eq!((shell.access_epoch, shell.access_state_hash), (1, None));
    assert_eq!(shell.effective_access_level, "read");
    assert_eq!(device.links(&note), [HOME]);

    // Before the first read, neither another folder nor a tombstone changes that. That
    // read answers the tombstone as well, and nothing else is asked for.
    let _ = device.list(OTHER, &[row], &[]);
    let listed = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    assert_eq!(listed.unplaced_document_ids, ["doc-1"]);
    let run = device.run(1, refuses(403));
    assert_eq!(run.asked(), [] as [[&str; 1]; 0]);
    assert_eq!(run.outcome().next_due_in_ms, Some(15 * 60 * 1_000));
    assert_eq!(device.links(&note), [HOME]);
    let waits = Disputed { attempts: 0 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), waits)]);
}

/// A folder that this device loses takes its links along, and no head is read then.
#[test]
fn a_note_that_lost_a_link_together_with_the_folder_gets_it_back() {
    let mut device = Device::new();
    let note = device.note_in_both("doc-1");
    let db = &mut device.world.db;
    replace_document_container_links(db, &note.id, &[OTHER], &after(0)).unwrap();
    let row = note.row(note.head());
    let claim = |attempts| [(HOME.to_owned(), Claimed { attempts })];
    let listed = device.list(HOME, std::slice::from_ref(&row), &[]);
    assert_eq!(listed.unplaced_document_ids, ["doc-1"]);
    assert!(!device.owes_read(&note));
    assert_eq!(device.evidence(&note), claim(0));
    // Nothing is shown before the head, and a refused one is asked for again later.
    assert_eq!(device.links(&note), [OTHER]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(HOME)));
    let _ = device.run(1, refuses(403));
    assert_eq!(device.evidence(&note), claim(1));
    // The next row asks at once.
    let listed = device.list(HOME, std::slice::from_ref(&row), &[]);
    assert_eq!(listed.unplaced_document_ids, ["doc-1"]);
    assert_eq!(device.evidence(&note), claim(0));

    let run = device.run(2, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.evidence(&note), []);
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
}

/// No head could be read, and then the folder went with its links. The tombstone asks for
/// nothing any more, and must not keep the note away once the folder is back.
#[test]
fn a_tombstone_from_before_the_folder_was_lost_does_not_count_once_it_is_back() {
    let mut device = Device::new();
    let note = device.note_in_both("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    let mut minutes = 1;
    for _ in 0..MAX_REFUSED_HEAD_READS {
        let _ = device.run(minutes, refuses(403));
        minutes += 40 * 60;
    }
    let used_up = |attempts| [(HOME.to_owned(), Hidden { attempts })];
    let of_no_link = used_up(MAX_REFUSED_HEAD_READS);
    assert_eq!(device.evidence(&note), of_no_link);
    let at = after(2);
    let db = &mut device.world.db;
    let lost = quarantine_containers_discovery(db, &[(HOME, &at)]).unwrap();
    assert_eq!(lost, [HOME]);
    assert_eq!(device.evidence(&note), of_no_link);

    let organization_id = device.world.alice.author.organization_id.clone();
    let db = &mut device.world.db;
    let lost = get_container_tombstone(db, HOME).unwrap().unwrap();
    assert!(clear_container_tombstone_if_generation(db, HOME, lost.generation).unwrap());
    seed_container(db, HOME, &organization_id, None, true);
    let mut row = note.row(note.head());
    row.updated_at = after(3);
    let listed = device.list(HOME, &[row], &[]);
    assert_eq!(listed.unplaced_document_ids, ["doc-1"]);
    let claim = Claimed { attempts: 0 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), claim)]);
    let run = device.run(minutes, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.links(&note), [OTHER, HOME]);
    assert_eq!(device.evidence(&note), []);
}

#[test]
fn a_claim_goes_with_a_tombstone_the_folder_or_the_note() {
    for gone in ["tombstone", "folder", "note"] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        let mut row = note.row(note.head());
        row.linked_container_ids = vec![HOME.to_owned(), OTHER.to_owned()];
        let _ = device.list(OTHER, &[row], &[]);
        assert_eq!(
            device.evidence(&note),
            [(OTHER.to_owned(), Claimed { attempts: 0 })]
        );
        let db = &mut device.world.db;
        match gone {
            "folder" => {
                let lost = [(OTHER, after(1))];
                let lost = lost.each_ref().map(|(id, at)| (*id, at.as_str()));
                assert_eq!(quarantine_containers_discovery(db, &lost).unwrap(), [OTHER]);
            }
            "note" => {
                assert!(delete_document_local_records(db, "documents", &note.local_id).unwrap());
            }
            _ => {
                let listed = device.list(OTHER, &[], &[note.tombstone(OTHER, 1)]);
                assert_eq!(listed.unplaced_document_ids, NONE);
            }
        }
        let run = device.run(2, refuses(403));
        assert_eq!(run.asked(), [] as [Vec<String>; 0], "{gone}");
        assert_eq!(device.evidence(&note), [], "{gone}");
    }
}

/// A hold may stay when a note is deleted here. If the note comes back, its first
/// read decides the hold.
#[test]
fn an_old_hold_does_not_hide_a_note_that_comes_back() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    let db = &mut device.world.db;
    assert!(delete_document_local_records(db, "documents", &note.local_id).unwrap());
    let mut row = note.row(note.head());
    row.updated_at = after(2);
    let listed = device.list(HOME, &[row], &[]);
    assert_eq!(listed.discovered_document_ids, ["doc-1"]);
    let db = &mut device.world.db;
    let found = find_document_by_server_id(db, "documents", "doc-1").unwrap();
    note.local_id = found.unwrap().local_id;
    device.read(&note, note.head());
    let db = &mut device.world.db;
    let shown = list_shown_document_container_links(db, "doc-1").unwrap();
    assert_eq!(shown, [HOME]);
}

/// A read of several heads verifies them all before it stores what they say.
#[test]
fn a_head_that_was_verified_but_not_stored_is_still_owed() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinked(&mut note, Link, OTHER);
    let db = &mut device.world.db;
    advance_document_manifest_checkpoint(
        db,
        crate::sync::ServedProjectionRef::from_wire(note.head()),
        None,
        true,
        &after(0),
    )
    .unwrap();
    let row = note.row(note.head());
    let listed = device.list(OTHER, std::slice::from_ref(&row), &[]);
    assert_eq!(listed.discovered_document_ids, ["doc-1"]);
    assert_eq!(device.links(&note), [HOME]);

    device.settle(&note, note.head());
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
}

#[test]
fn an_older_head_in_a_listing_does_not_take_a_newer_one_back() {
    let mut device = Device::new();
    let mut note = device.note_in_both("doc-1");
    device.relinked(&mut note, Unlink, HOME);
    device.read(&note, note.head());
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    let before = state(&mut device, &note);
    let _ = device.list(HOME, &[note.row(&note.heads[0])], &[]);
    let _ = device.list(HOME, &[note.row(&note.heads[1])], &[]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(state(&mut device, &note), before);
}

/// The note is still shown where the user wanted it, and the known head says where
/// it is.
#[test]
fn a_row_of_a_refused_move_owes_a_read_at_the_known_head_too() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    device.move_to_other(&note);
    park_move_as_denied(&mut device.world.db, "doc-1");
    let listed = device.list(HOME, &[note.row(note.head())], &[]);
    assert_eq!(listed.discovered_document_ids, ["doc-1"]);
    assert!(device.owes_read(&note));
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    device.settle(&note, note.head());
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
}

/// The server cannot make the device forget that a head has named the folder.
#[test]
fn a_new_tombstone_does_not_hide_what_a_head_has_refuted() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    let run = device.run(1, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    let listed = device.list(HOME, &[], &[note.tombstone(HOME, 2)]);
    assert_eq!(listed.unplaced_document_ids, ["doc-1"]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    assert_eq!(
        device.evidence(&note),
        [(HOME.to_owned(), Disputed { attempts: 0 })]
    );
}
